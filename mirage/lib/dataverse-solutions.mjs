// Solution export and import over the Dataverse Web API: ExportSolution (synchronous), ImportSolution and ImportSolutionAsync.
// They need the miscellaneous privileges prvExportCustomization and prvImportCustomization (held by System Administrator and
// System Customizer).
//
// Export builds a Solution zip (solution.xml, customizations.xml, [Content_Types].xml) from the components a solution holds:
// state.dataverse.solutionComponents, filled by metadata writes that name the solution in MSCRM.SolutionUniqueName
// (dataverse-metadata-relationships.mjs withSolutionMembership). A solution loaded from a source starts from the source's own
// files (solution-source-archive.mjs). Import reads the zip with the Solution reader
// (solution-documents.mjs and solution-schema.mjs) and creates each component through the metadata create
// functions (createTable, replaceColumn, createOneToMany, createManyToMany, createGlobalSet), so the rows, mappings and
// metadata log match an API-created component. An import runs in one isolated store transaction: a throw discards it.
//
// Patches, staging, upgrades, async export and the preferred solution are in dataverse-solution-messages.mjs.
// A managed import records the managed layer of each table and column it brings (managedLayers, dataverse-solution-messages.mjs).
// Each component the import introduces records its solution (componentOrigin), so uninstall and upgrade remove only what a removed
// managed solution introduced. HoldingSolution imports stage an upgrade. Not modelled: ExportComponentsParams and the Export*Settings
// flags (ignored), workflow activation (PublishWorkflows decides the state of plug-in steps only), and the ImportJobKey lookup beyond the
// importjob id. App/form/view/workflow definitions and opaque asset bytes
// persist in bounded, per-solution transport layers; metadata rows share the record store and export retains current edits.
// Error messages and statuses the platform does not document are guesses.
import { bindOrganizationHook } from './store-hooks.mjs';
import { DataError } from './data-error.mjs';
import { idsOf, stampMs, systemClock } from './runtime-clock.mjs';
import { contextUrl } from './dataverse-odata.mjs';
import { errorNumber, whenJobSettled } from './dataverse-async.mjs';
import { solutionAssetDocuments } from './solution-documents.mjs';
import { parseSchemaDocument, parseZipDocument } from './solution-schema.mjs';
import { parseSolutionXml, child, childText, labelsOf, pickLabel } from './solution-xml.mjs';
import { solutionFormulaResolver } from './solution-formulas.mjs';
import {
  IMPORTED_GLOBAL_SET,
  createTable,
  replaceColumn,
  createKey,
  updateTable,
  activateKey,
} from './dataverse-metadata-tables.mjs';
import {
  readSolutionAssetEntries,
  appendSolutionAssetLayer,
  latestSolutionAssetEntries,
  solutionAssetLayers,
} from './dataverse-solution-assets.mjs';
import { dropCoveredAssetLayers } from './solution-asset-coverage.mjs';
import {
  solutionDocumentComponents,
  applySolutionPayloads,
  mergeSolutionXml,
  mergeSolutionCustomizationEntries,
} from './dataverse-solution-components.mjs';
import { deletedSecurityOf, isDeletedSecurity } from './solution-security-export.mjs';
import { assemblyFullName, isDeletedRecord, isPublishedApp, writeJoinedRecords } from './solution-record-export.mjs';
import {
  archiveVariables,
  componentParameters,
  referenceComponents,
  variableComponents,
} from './solution-variable-import.mjs';
import { archivePlugins, pluginComponents } from './solution-plugin-import.mjs';
import { addStepMessages, registrationOrganization } from './dataverse-plugin-registration.mjs';
import { contentOf } from './dataverse-web-resource-content.mjs';
import { standardTableDef } from './dataverse-standard.mjs';
import { isPlatformColumn, rowOwners, tableBehaviors, takeoverRules } from './managed-takeover.mjs';
import { mappingsChangedInPlace } from './metadata-version.mjs';
import { archivePluginTypeIds, assertImportedPluginTypes } from './custom-api-plugin-type.mjs';
import {
  installSolutionDelete,
  installSolutionMessages,
  entriesOfSolution,
  holdingArchive,
  assertStageable,
  baseMissingError,
  dropHoldingMarkers,
  reserveImportJobId,
  releaseImportJobId,
  metadataIdOf,
  componentsOf,
  addMemberRows,
} from './dataverse-solution-messages.mjs';
import { markStagedUpgrades } from './state-migration.mjs';
import { registerInternalMessage } from './dataverse-addon-common.mjs';
import { securityDefinitions, mergeInventory } from './solution-inventory.mjs';
import {
  hasSolutionSecurity,
  importSolutionSecurity,
  ownerColumns,
  securityComponents,
} from './dataverse-security.mjs';
import { nextRowVersion, withStoredVersions } from './dataverse-changes.mjs';
import { dropUnpublished } from './dataverse-unpublished.mjs';
import { uuidV5 } from './uuid-v5.mjs';
import { forgetSourceSecurity, isSourceSecurity, listSourceSecurity } from './solution-security-members.mjs';
import { FORM_TYPE, RECORD_COMPONENT_TYPE, componentDefinitionRows } from './solution-component-types.mjs';
import { OPTION_LIST, addStateColumns, editedChoices, isStateColumn, withEditedOptions } from './column-options.mjs';
import { readSolutionSource } from './solution-source-archive.mjs';
import { isDeletedProcess } from './kept-source-columns.mjs';
import { zipOf } from './zip-writer.mjs';
import { isElastic } from './dataverse-elastic.mjs';
import { isSecuredField } from './dataverse-fls.mjs';
import { organizationRecord } from './organization-context.mjs';
import {
  createOneToMany,
  createManyToMany,
  addImportedOptions,
  inSource,
  createGlobalSet,
  declaredSets,
  localOptions,
  requireMetadataPrivilege,
  addSolutionComponents,
  joinSolution,
  leaveSolutionsAsRow,
  namedSolution,
  solutionHeadersOf,
  assertUnpatched,
  lastMetadataSeq,
  managedLayerOf,
  managedLayerId,
  layerStack,
  activeOnTop,
  projectManagedFlags,
  DEFAULT_SOLUTION,
} from './dataverse-metadata-relationships.mjs';
import { componentObjectId } from './dataverse-metadata-writes.mjs';

const DEFAULT_LCID = 1033;
// asyncoperation.operationtype of an ImportSolutionAsync job: 203 "Import Solution Async Operation".
const IMPORT_SOLUTION_TYPE = 203;
const lower = (value) => String(value ?? '').toLowerCase();
const sameGuid = (a, b) => lower(idOf(a)) === lower(idOf(b));
const idOf = (value) => (value && typeof value === 'object' ? value.id : value);
const invalid = (message) => new DataError(message, 400, 'InvalidRequest');
// A stored date, held across a small backward step of the wall clock (runtime-clock.mjs stampMs).
const stamp = (api) => new Date(stampMs(api.store, api.clock ?? systemClock)).toISOString();
const rowsOf = (store, table) => store.state.tables?.[table] ?? [];

// Seeded Dataverse-only tables: solution, publisher and importjob. The writable columns named
// here are the ones the simulator reads and writes; the rest of the documented columns are not modelled.
const UUID = { dataverseType: 'uniqueidentifier' },
  TEXT = { dataverseType: 'nvarchar' },
  INT = { dataverseType: 'int' };
const DT = { dataverseType: 'datetime' };
const BIT = { dataverseType: 'bit' };
const SEEDS = {
  solution: {
    set: 'solutions',
    id: 'solutionid',
    name: 'friendlyname',
    fields: {
      solutionid: UUID,
      uniquename: TEXT,
      friendlyname: TEXT,
      version: TEXT,
      ismanaged: BIT,
      isvisible: BIT,
      publisherid: { dataverseType: 'lookup', targets: ['publisher'] },
      parentsolutionid: { dataverseType: 'lookup', targets: ['solution'] },
      description: TEXT,
      installedon: DT,
      createdon: DT,
      modifiedon: DT,
    },
  },
  publisher: {
    set: 'publishers',
    id: 'publisherid',
    name: 'friendlyname',
    fields: {
      publisherid: UUID,
      uniquename: TEXT,
      friendlyname: TEXT,
      customizationprefix: TEXT,
      customizationoptionvalueprefix: INT,
      description: TEXT,
      emailaddress: TEXT,
      supportingwebsiteurl: TEXT,
    },
  },
  // One row per solution and component. Written by addSolutionComponentRows (metadata writes and imports).
  solutioncomponent: {
    set: 'solutioncomponents',
    id: 'solutioncomponentid',
    name: 'solutioncomponentid',
    fields: {
      solutioncomponentid: UUID,
      solutionid: { dataverseType: 'lookup', targets: ['solution'] },
      objectid: UUID,
      componenttype: INT,
      rootcomponentbehavior: INT,
      ismetadata: BIT,
    },
  },
  // The name and number of each component type (solution-component-types.mjs). Only these columns are recorded: the table has
  // no reference page.
  solutioncomponentdefinition: {
    set: 'solutioncomponentdefinitions',
    id: 'solutioncomponentdefinitionid',
    name: 'name',
    fields: { solutioncomponentdefinitionid: UUID, name: TEXT, solutioncomponenttype: INT },
  },
  importjob: {
    set: 'importjobs',
    id: 'importjobid',
    name: 'name',
    fields: {
      importjobid: UUID,
      name: TEXT,
      data: TEXT,
      progress: { dataverseType: 'float' },
      solutionname: TEXT,
      solutionid: UUID,
      operationcontext: TEXT,
      importcontext: TEXT,
      startedon: DT,
      completedon: DT,
    },
  },
};

export function seedMappings(store) {
  for (const [logical, def] of Object.entries(SEEDS)) {
    const mapping = (store.state.mappings[logical] ??= {
      logicalName: logical,
      entitySet: def.set,
      idColumn: def.id,
      nameColumn: def.name,
      userConfigured: true,
      dataverseOnly: true,
      fields: {},
      relationships: {},
    });
    mapping.fields ??= {};
    for (const [name, type] of Object.entries(def.fields)) mapping.fields[name] ??= type;
    store.state.tables[logical] ??= [];
  }
  const { tables } = store.state;
  tables.solutioncomponentdefinition = withStoredVersions(
    componentDefinitionRows(),
    tables.solutioncomponentdefinition,
    'solutioncomponentdefinitionid',
  );
}

// ---- XML writing
// The shapes are the ones solution-schema.mjs parseSchemaDocument reads back.

const esc = (value) =>
  String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);

const el = (name, text) =>
  text === undefined || text === null || text === '' ? '' : `<${name}>${esc(text)}</${name}>`;
const nilEl = (name, text) =>
  text === undefined || text === null || text === '' ? `<${name} xsi:nil="true" />` : `<${name}>${esc(text)}</${name}>`;
const XSI = 'http://www.w3.org/2001/XMLSchema-instance';
// The version of a Solution that states none (recorded 2027-01-01, two runs).
const DEFAULT_VERSION = '1.0';
// A write of the solution row takes two to four numeric parts, while an import keeps any text. The update refusals follow
// the create ones: the recording holds no refused update.
function checkRowVersion(version) {
  const parts = version.split('.');
  let problem = null;
  if (parts.length < 2 || parts.length > 4) problem = 'Invalid number of components in version.';
  else if (!parts.every((part) => /^\d{1,10}$/.test(part) && Number(part) <= 2147483647))
    problem = 'The version is in an invalid format.';
  if (problem)
    throw new DataError(`${problem} Version: ${version}`, 400, 'InvalidRequest', { innerCode: '0x8004f01e' });
}
const ORG_VERSION = '9.2.0.0'; // NOSONAR: version string, not a network target; the simulated organization's version as the export header states it
const labelRows = (tag, labels, row) =>
  `<${tag}>${Object.entries(labels ?? {})
    .map(([code, text]) => `<${row} description="${esc(text)}" languagecode="${esc(code)}" />`)
    .join('')}</${tag}>`;
const BEHAVIOR_NUMBER = { UserLocal: 1, DateOnly: 2, TimeZoneIndependent: 3 };
const BEHAVIOR_NAME = { 1: 'UserLocal', 2: 'DateOnly', 3: 'TimeZoneIndependent' };
// Web API @odata.type names for the column types the simulator creates through the metadata API.
const ATTRIBUTE_ODATA = {
  nvarchar: 'String',
  memo: 'Memo',
  ntext: 'Memo', // the type a Dataverse export states
  int: 'Integer',
  bigint: 'BigInt',
  decimal: 'Decimal',
  float: 'Double',
  money: 'Money',
  bit: 'Boolean',
  datetime: 'DateTime',
  picklist: 'Picklist',
  multiselectpicklist: 'MultiSelectPicklist',
  file: 'File',
  image: 'Image',
};
// Columns Dataverse creates on every table: never part of a solution's customizations.
const SYSTEM_COLUMNS = new Set([
  'createdon',
  'createdby',
  'createdonbehalfby',
  'modifiedon',
  'modifiedby',
  'modifiedonbehalfby',
  'statecode',
  'statuscode',
  'versionnumber',
  'ownerid',
  'owninguser',
  'owningteam',
  'owningbusinessunit',
  'importsequencenumber',
  'overriddencreatedon',
  'timezoneruleversionnumber',
  'utcconversiontimezonecode',
]);

const MEDIA = new Set(['file', 'image']);
const LOOKUPS = new Set(['lookup', 'customer']);
// The lookups a solution carries as columns: the ones a relationship of the table made, not the platform's own.
const isExportedLookup = (name, field) =>
  LOOKUPS.has(field?.dataverseType) && !SYSTEM_COLUMNS.has(name) && field.columnMetadata?.isCustomField !== false;

// DisplayMask: where the column shows, and whether it is the primary image or name. A column keeps the mask it was imported
// with; the settings changed since win.
function displayMaskOf(name, field, primary, shown) {
  const f = field.columnMetadata ?? {};
  const tokens = new Set(
    String(f.displayMask ?? '')
      .split('|')
      .filter(Boolean),
  );
  const set = (token, value) => {
    if (value === true) tokens.add(token);
    else if (value === false) tokens.delete(token);
  };
  if (field.dataverseType === 'image') set('PrimaryImage', f.isPrimaryImage);
  set('ValidForAdvancedFind', f.isValidForAdvancedFind);
  set('ValidForForm', shown?.IsValidForForm ?? (primary ? true : undefined));
  set('ValidForGrid', shown?.IsValidForGrid);
  if (primary) for (const token of ['ValidForRead', 'PrimaryName']) tokens.add(token);
  return [...tokens].join('|');
}

/** The file of a calculated, rollup or formula column's definition in the archive: { name, data }, or null. */
function formulaFile(logical, name, { formulaDefinition: text }) {
  if (!text) return null;
  const xaml = /^\s*(?:<\?xml|<)/.test(text);
  return xaml
    ? { name: `Formulas/${logical}-${name}.xaml`, data: Buffer.from(text, 'utf8') }
    : { name: `Formulas/${logical}-${name}.yaml`, data: Buffer.from(`${name}: ${JSON.stringify(text)}\n`, 'utf8') };
}

// The choice of a column: the name of its global set, or the options of its own.
function columnOptionsXml(field, type, schemaName) {
  const set = field.columnMetadata?.optionSet;
  const setName = field.globalOptionSet ?? (set?.isGlobal ? set.name : null);
  if (setName) return el('OptionSetName', setName);
  if (!set?.options?.length) return '';
  return `<optionset Name="${esc(set.name ?? schemaName)}">${[
    el('OptionSetType', set.type ?? (type === 'bit' ? 'bit' : 'picklist')),
    labelRows('displaynames', set.displayLabels, 'displayname'),
    labelRows('Descriptions', set.descriptionLabels, 'Description'),
    `<options>${set.options.map(optionXmlOf).join('')}</options>`,
  ].join('')}</optionset>`;
}

// The facts an export writes for a column: its column metadata, or what a created lookup keeps on the field itself.
const exportedFacts = (field, name) => ({
  schemaName: field.schemaName ?? name,
  requiredLevel: field.requiredLevel,
  labels: field.labels ?? (field.label ? { [DEFAULT_LCID]: field.label } : {}),
  descriptionLabels: field.descriptionLabels,
  autoNumberFormat: field.autoNumberFormat,
  ...Object.fromEntries(Object.entries(field.columnMetadata ?? {}).filter(([, value]) => value != null)),
});
const limitsXml = (f, type) =>
  MEDIA.has(type)
    ? el('MaxValue', f.maxSizeInKB ?? f.maxValue) // the size limit of a file or image, in KB
    : el('MinValue', f.minValue) + el('MaxValue', f.maxValue);

function attributeXml(mapping, logical, name, { primary = false, formulas }) {
  const field = mapping.fields[name];
  const f = exportedFacts(field, name);
  const type = field.dataverseType;
  const formula = formulaFile(logical, name, f);
  if (formula) formulas?.set(formula.name, formula);
  // Member order as a Dataverse export writes it: Type, Name, LogicalName, RequiredLevel, DisplayMask, IsCustomField, the audit,
  // security, filter and number settings, the labels, then Format, Behavior, MaxLength, MinValue, MaxValue, the default and the
  // option set. Accuracy stays (the reader takes it for precision).
  return `<attribute PhysicalName="${esc(f.schemaName)}">${[
    el('Type', type),
    el('Name', f.schemaName),
    el('LogicalName', name),
    el('RequiredLevel', f.requiredLevel),
    el('DisplayMask', displayMaskOf(name, field, primary, mapping.dataverseMetadata?.attributes?.[name])),
    el('IsCustomField', isPlatformColumn(logical, name, f) ? 0 : 1),
    optionalBooleanXml(f.isAuditEnabled, 'IsAuditEnabled'),
    optionalBooleanXml(isSecuredField(field) || f.isSecured, 'IsSecured'),
    formula ? el('SourceType', f.sourceType) : '',
    optionalBooleanXml(f.isGlobalFilterEnabled, 'IsGlobalFilterEnabled'),
    optionalBooleanXml(f.isSortableEnabled, 'IsSortableEnabled'),
    el('AutoNumberFormat', f.autoNumberFormat),
    formula ? el('FormulaDefinitionFileName', `/${formula.name}`) : '',
    labelRows('displaynames', f.labels, 'displayname'),
    labelRows('Descriptions', f.descriptionLabels, 'Description'),
    el('Format', f.format),
    field.dateTimeBehavior ? el('Behavior', BEHAVIOR_NUMBER[field.dateTimeBehavior] ?? 1) : '',
    el('MaxLength', f.maxLength),
    el('Length', type === 'nvarchar' ? f.databaseLength : undefined), // Dataverse states it for text columns only
    el('Accuracy', f.precision),
    el('AccuracySource', f.precisionSource),
    limitsXml(f, type),
    el('AppDefaultValue', f.defaultFormValue ?? f.appDefaultValue),
    columnOptionsXml(field, type, f.schemaName),
  ].join('')}</attribute>`;
}

// The status and status reason of a table the metadata API created, with the values added to them.
function stateColumnXml(name, field) {
  const key = OPTION_LIST[field.dataverseType];
  const item = { statuses: 'status', states: 'state' }[key];
  const items = field[key].map((option) => {
    const facts = { value: option.value, state: option.state, defaultstatus: option.defaultStatus };
    const attributes = Object.entries(facts)
      .filter(([, value]) => value !== undefined)
      .map(([fact, value]) => ` ${fact}="${Number(value)}"`);
    const labels = labelRows('labels', option.labels ?? { [DEFAULT_LCID]: option.label }, 'label');
    return `<${item}${attributes.join('')}>${labels}</${item}>`;
  });
  return `<attribute PhysicalName="${field.schemaName}">${[
    el('Type', field.dataverseType),
    el('Name', name),
    el('LogicalName', name),
    el('IsCustomField', 0),
    labelRows('displaynames', { [DEFAULT_LCID]: field.label }, 'displayname'),
    `<optionset Name="${name}">${el('OptionSetType', field.dataverseType)}${el('IsGlobal', 0)}<${key}>${items.join('')}</${key}></optionset>`,
  ].join('')}</attribute>`;
}

function memberColumnsXml(mapping, logical, names, formulas) {
  const attributes = [];
  for (const name of names) {
    const field = mapping.fields?.[name];
    if (!field || name === mapping.idColumn) continue;
    const primary = name === mapping.nameColumn;
    // A lookup is made by its relationship; its attribute brings the name, labels and settings.
    if (!primary && ATTRIBUTE_ODATA[field.dataverseType] === undefined && !isExportedLookup(name, field)) continue;
    attributes.push(attributeXml(mapping, logical, name, { primary, formulas }));
  }
  return attributes;
}

function entityXml(state, mapping, logical, names, formulas) {
  const dm = mapping.dataverseMetadata ?? {};
  const labels = tableLabels(state, mapping, logical);
  const attributes = memberColumnsXml(mapping, logical, names, formulas);
  for (const name of ['statecode', 'statuscode'])
    if (mapping.fields?.[name] && isStateColumn(mapping, name))
      attributes.push(stateColumnXml(name, withEditedOptions(mapping, name, mapping.fields[name])));
  // Member order as a Dataverse export writes it: Name (the display and logical names), then EntityInfo/entity with the labels,
  // the attributes and the flags. The primary id and name are not members: the reader takes them from the attributes.
  const displayName = labels.DisplayName[DEFAULT_LCID] ?? logical;
  return `<Entity><Name LocalizedName="${esc(displayName)}" OriginalName="${esc(logical)}" /><EntityInfo><entity Name="${esc(logical)}">${[
    tableLabelsXml(labels),
    `<attributes>${attributes.join('')}</attributes>`,
    `<EntityKeys>${(mapping.alternateKeys ?? [])
      .filter((key) => !key.builtIn)
      .map(
        (key) =>
          `<EntityKey>${el('Name', key.schemaName ?? key.name)}${el('LogicalName', key.name)}${labelRows('displaynames', key.labels, 'displayname')}<EntityKeyAttributes>${key.attributes.map((name) => el('AttributeName', name)).join('')}</EntityKeyAttributes></EntityKey>`,
      )
      .join('')}</EntityKeys>`,
    el('EntitySetName', mapping.entitySet),
    el('TableType', mapping.tableType ?? dm.TableType),
    el('DataSourceId', dm.DataSourceId),
    el('DataProviderId', dm.DataProviderId),
    optionalBooleanXml(dm.ChangeTrackingEnabled, 'ChangeTrackingEnabled'),
    optionalBooleanXml(dm.IsOptimisticConcurrencyEnabled, 'IsOptimisticConcurrencyEnabled'),
    optionalBooleanXml(dm.IsAuditEnabled, 'IsAuditEnabled'),
    el('OwnershipTypeMask', mapping.ownership ?? 'OrganizationOwned'),
    el('IsActivity', dm.IsActivity === true ? 1 : 0),
    el('HasRelatedNotes', dm.HasNotes === true ? 1 : 0),
    el('HasRelatedActivities', 0),
    optionalBooleanXml(dm.IsConnectionsEnabled?.Value, 'IsConnectionsEnabled'),
  ].join('')}</entity></EntityInfo></Entity>`;
}

function relationshipSides(state, schemaName) {
  const want = lower(schemaName);
  const hits = [];
  for (const [logical, table] of Object.entries(state.mappings ?? {})) {
    for (const [nav, rel] of Object.entries(table.relationships ?? {})) {
      const name = rel.schemaName ?? (rel.intersect ? rel.intersect.entity : `${logical}_${nav}`);
      if (lower(name) === want) hits.push({ logical, nav, rel });
    }
  }
  return hits;
}

function relationshipXml(state, schemaName, sides) {
  const many = sides.find((side) => side.rel.intersect);
  if (many) {
    const { logical, nav, rel } = many;
    const [first, second] = [
      { entity: logical, navigation: nav, attribute: rel.intersect.from },
      { entity: rel.entity, navigation: rel.partner, attribute: rel.intersect.to },
    ];
    return `<EntityRelationship Name="${esc(schemaName)}">${[
      el('EntityRelationshipType', 'ManyToMany'),
      relationshipFactsXml(rel),
      el('IntersectEntityName', rel.intersect.entity),
      el('Entity1LogicalName', first.entity),
      el('Entity2LogicalName', second.entity),
      el('Entity1IntersectAttribute', first.attribute),
      el('Entity2IntersectAttribute', second.attribute),
      `<EntityRelationshipRoles>${[first, second]
        .map(
          (role, index) =>
            `<EntityRelationshipRole>${[
              el('AssociationRoleOrdinal', index + 1),
              el('EntityName', role.entity),
              el('NavigationPropertyName', role.navigation),
              el('IntersectAttribute', role.attribute),
              menuXml(index === 0 ? rel.menu1 : rel.menu2),
            ].join('')}</EntityRelationshipRole>`,
        )
        .join('')}</EntityRelationshipRoles>`,
    ].join('')}</EntityRelationship>`;
  }
  const referencing = sides.find((side) => side.rel.many === false);
  const { logical, nav, rel } = referencing;
  const lookup = state.mappings[logical]?.fields?.[rel.from];
  const lookupSchema = lookup?.columnMetadata?.schemaName ?? lookup?.schemaName ?? rel.from;
  // Member order as a Dataverse export writes it. ReferencedAttributeName is kept although a Dataverse export omits it: the
  // reader and createOneToMany take the referenced column from it.
  return `<EntityRelationship Name="${esc(schemaName)}">${[
    el('EntityRelationshipType', 'OneToMany'),
    relationshipFactsXml(rel),
    el('IsHierarchical', rel.hierarchical ? 1 : 0),
    el('ReferencingEntityName', logical),
    el('ReferencedEntityName', rel.entity),
    el('ReferencingAttributeName', lookupSchema),
    el('ReferencedAttributeName', rel.to),
    ...Object.entries(rel.cascade ?? {}).map(([key, value]) =>
      el(`Cascade${key[0].toUpperCase()}${key.slice(1)}`, value),
    ),
    `<EntityRelationshipRoles><EntityRelationshipRole>${el('NavigationPropertyName', nav)}${el('RelationshipRoleType', 1)}${menuXml(rel.associatedMenu)}</EntityRelationshipRole><EntityRelationshipRole>${el('NavigationPropertyName', rel.partner)}${el('RelationshipRoleType', 0)}</EntityRelationshipRole></EntityRelationshipRoles>`,
  ].join('')}</EntityRelationship>`;
}

function relationshipFactsXml(rel) {
  return [
    el('IntroducedVersion', rel.introducedVersion),
    ...Object.entries({
      isCustomizable: 'IsCustomizable',
      isManaged: 'IsManaged',
      isCustomRelationship: 'IsCustomRelationship',
      isValidForAdvancedFind: 'IsValidForAdvancedFind',
    }).map(([key, name]) => optionalBooleanXml(rel[key], name)),
    el('RelationshipBehavior', rel.relationshipBehavior),
    el('SecurityTypes', rel.securityTypes),
  ].join('');
}

function optionalBooleanXml(value, name) {
  if (typeof value !== 'boolean') return '';
  return el(name, value ? 1 : 0);
}

function menuXml(menu) {
  if (!menu) return '';
  return [
    el('NavPaneDisplayOption', menu.behavior),
    el('NavPaneArea', menu.group),
    el('NavPaneOrder', menu.order),
    optionalBooleanXml(menu.isCustomizable, 'IsCustomizable'),
    menu.labels ? labelRows('CustomLabels', menu.labels, 'CustomLabel') : '',
  ].join('');
}

// One option of a choice, with its colour, description and the facts an import kept.
function optionXmlOf(option) {
  let external = '';
  if (option.externalValue !== undefined) external = ' ExternalValue="' + esc(option.externalValue) + '"';
  let hidden = '';
  if (option.isHidden !== undefined) hidden = ' IsHidden="' + (option.isHidden ? 1 : 0) + '"';
  if (option.color) hidden += ' Color="' + esc(option.color) + '"';
  const described = Object.keys(option.descriptionLabels ?? {}).length > 0;
  return (
    '<option value="' +
    Number(option.value) +
    '"' +
    external +
    hidden +
    '>' +
    labelRows('labels', option.labels, 'label') +
    (described ? labelRows('Descriptions', option.descriptionLabels, 'Description') : '') +
    '</option>'
  );
}

function optionSetXml(set) {
  return `<optionset Name="${esc(set.name)}">${[
    el('OptionSetType', 'picklist'),
    el('IsGlobal', 1),
    el('IsCustomizable', set.isCustomizable === false ? 0 : 1),
    el('IntroducedVersion', set.introducedVersion),
    labelRows('displaynames', set.displayLabels, 'displayname'),
    labelRows('Descriptions', set.descriptionLabels, 'Description'),
    `<options>${(set.options ?? []).map(optionXmlOf).join('')}</options>`,
  ].join('')}</optionset>`;
}

// ---- Export of a solution, or of tables, that a Solution source defines

// Adds the members that another source defines (missing) to the export of a solution. others are the parts of those sources.
function bringTables(root, files, others, schema, missing) {
  if (!others.length) return root;
  const merged = mergeSolutionXml(
    root,
    others.map((other) => sourceTables(other.customizations, root, schema, missing)).reduce(mergeSolutionXml),
  );
  const tables = entityNodes(merged);
  for (const other of others)
    for (const item of formulaFiles(other.files, tables, missing)) files.set(lower(item.name), item);
  return merged;
}

// The global choices of a source as they are now: without the deleted ones, and with the edited lists.
function currentChoices(root, state, deleted) {
  const declared = child(root, 'optionsets');
  if (!declared) return [];
  declared.children = declared.children.filter((node) => !deleted.has(lower(node.attrs.Name)));
  for (const set of editedChoices(state)) {
    const at = declared.children.findIndex((node) => lower(node.attrs.Name) === lower(set.name));
    if (at >= 0) declared.children[at] = parseSolutionXml(optionSetXml(set));
  }
  return declared.children;
}

// Drops the processes that a person deleted, with their JSON or XAML files.
function dropDeletedProcesses(root, files, state) {
  const list = child(root, 'Workflows');
  if (!list) return;
  const isDeleted = (node) => isDeletedProcess(state, node.attrs.WorkflowId);
  for (const node of list.children.filter(isDeleted))
    for (const member of ['JsonFileName', 'XamlFileName'])
      files.delete(lower(childText(node, member)).replace(/^\/+/, ''));
  list.children = list.children.filter((node) => !isDeleted(node));
}

// What a Solution source brings to an export: root (its customizations.xml node, with the option lists edited since), files (web
// resources, plug-in assemblies and other content), tables (logical name -> Entity node), relationships (names) and roots (the
// RootComponent entries). A table the solution was given from another source comes with its relationships. null without one.
async function readExportSource(api, row) {
  const schema = typeof api.schema === 'function' ? api.schema() : api.schema;
  const layers = schema?.layers ?? [];
  const { state } = api.store;
  const org = organizationRecord(api.store)?.organizationid;
  const own = layers.filter(
    (layer) =>
      layer.manifest &&
      lower(layer.solution) === lower(row.uniquename) &&
      sourceSolutionId(org, layer.solution) === lower(row.solutionid),
  );
  const members = new Set(
    entriesOfSolution(state, row.solutionid)
      .filter((entry) => entry.kind === 'entity')
      .map((entry) => lower(entry.logical)),
  );
  // A Solution may be in several sources; a later one goes on top, as when they are loaded.
  const parts = [];
  for (const layer of own) parts.push(await readSolutionSource(layer));
  const files = new Map(parts.flatMap((part) => part.files).map((file) => [lower(file.name), file]));
  const [first = { name: 'ImportExportXml', attrs: {}, children: [], text: '' }, ...later] = parts.map(
    (part) => part.customizations,
  );
  let root = later.reduce((earlier, node) => mergeSolutionXml(earlier, node), first);
  const stated = entityNodes(root);
  const missing = new Set([...members].filter((logical) => schema?.tables?.[logical] && !stated.has(logical)));
  if (missing.size) {
    const others = [];
    for (const layer of layersOfTables(schema, missing).filter((item) => !own.includes(item)))
      others.push(await readSolutionSource(layer));
    root = bringTables(root, files, others, schema, missing);
  }
  dropDeletedProcesses(root, files, state);
  const tables = entityNodes(root);
  if (!own.length && !tables.size) return null;
  const listed = state.dataverse?.sourceSolutions?.[`tables/${lower(row.solutionid)}`] ?? [];
  dropTables(root, tables, new Set(own.length ? listed.filter((logical) => !members.has(logical)) : []));
  for (const [logical, node] of tables) {
    applyEditedOptions(node, state.dataverse?.editedOptions?.[logical]);
    applyEditedLabels(node, editedLabelsOf(state, logical));
  }
  const deleted = new Set(state.dataverse?.deletedChoices);
  const choices = currentChoices(root, state, deleted);
  return {
    root,
    tables,
    files: [...files.values()],
    relationships: new Set((child(root, 'EntityRelationships')?.children ?? []).map((rel) => lower(rel.attrs.Name))),
    choices: new Set(choices.map((set) => lower(set.attrs.Name))),
    roots: own
      .flatMap((layer) => layer.rootComponents ?? [])
      .filter(
        (item) =>
          (item.type !== 1 || !listed.includes(lower(item.schemaName)) || members.has(lower(item.schemaName))) &&
          (item.type !== 9 || !deleted.has(lower(item.schemaName))) &&
          (item.type !== 29 || !isDeletedProcess(state, item.id)),
      ),
  };
}

const headerOf = (entity) => child(child(entity, 'EntityInfo'), 'entity');
const logicalOf = (entity) => lower(headerOf(entity)?.attrs.Name ?? childText(entity, 'Name'));
const entityNodes = (root) =>
  new Map((child(root, 'Entities')?.children ?? []).map((entity) => [logicalOf(entity), entity]));
const containerOf = (root, name) =>
  child(root, name) ?? (root.children.push({ name, attrs: {}, children: [], text: '' }), root.children.at(-1));
const relationshipTables = (rel) =>
  ['ReferencingEntityName', 'FirstEntityName', 'SecondEntityName', 'Entity1LogicalName', 'Entity2LogicalName']
    .map((name) => lower(childText(rel, name)))
    .filter(Boolean);

const sourcesOf = (item) => item.sources ?? [item.source];
const choicesOf = (schema, tables) =>
  new Set(
    [...tables].flatMap((logical) =>
      Object.values(schema.tables[logical].attributes).map((attribute) => lower(attribute.optionSetName)),
    ),
  );

// The source layers with files that define the tables, their relationships or the global choices their columns use.
function layersOfTables(schema, tables) {
  const choices = choicesOf(schema, tables);
  const sides = ['referencingEntity', 'referencedEntity', 'entity1', 'entity2'];
  const files = new Set(
    [
      ...[...tables].map((logical) => schema.tables[logical]),
      ...Object.values(schema.relationships ?? {}).filter((rel) => sides.some((side) => tables.has(lower(rel[side])))),
      ...Object.values(schema.optionSets ?? {}).filter((set) => choices.has(lower(set.name))),
    ].flatMap(sourcesOf),
  );
  return schema.layers.filter((layer) => [...files].some((file) => inSource(file, layer)));
}

// What another source adds to an export (root): the wanted tables, with the relationships and global choices root lacks.
function sourceTables(other, root, schema, wanted) {
  const choices = choicesOf(schema, wanted);
  const pick = (name, keep) => {
    const held = new Set((child(root, name)?.children ?? []).map((node) => lower(node.attrs.Name)));
    const children = (child(other, name)?.children ?? []).filter(
      (node) => keep(node) && (name === 'Entities' || !held.has(lower(node.attrs.Name))),
    );
    return { name, attrs: {}, children, text: '' };
  };
  return {
    ...other,
    children: [
      pick('Entities', (node) => wanted.has(logicalOf(node))),
      pick('EntityRelationships', (node) => relationshipTables(node).some((logical) => wanted.has(logical))),
      pick('optionsets', (node) => choices.has(lower(node.attrs.Name))),
    ],
  };
}

// The formula files that the columns of the wanted tables name.
function formulaFiles(files, tables, wanted) {
  const named = new Set(
    [...wanted].flatMap((logical) =>
      (child(headerOf(tables.get(logical)), 'attributes')?.children ?? []).map((item) =>
        lower(childText(item, 'FormulaDefinitionFileName')),
      ),
    ),
  );
  return files.filter(({ name }) => named.has(`/${lower(name)}`));
}

function dropTables(root, tables, dropped) {
  if (!dropped.size) return;
  const entities = child(root, 'Entities'),
    relationships = child(root, 'EntityRelationships');
  if (entities) entities.children = entities.children.filter((entity) => !dropped.has(logicalOf(entity)));
  if (relationships)
    relationships.children = relationships.children.filter(
      (rel) => !relationshipTables(rel).some((logical) => dropped.has(logical)),
    );
  for (const logical of dropped) tables.delete(logical);
}

const labelsNode = (labels) => ({
  name: 'labels',
  attrs: {},
  text: '',
  children: Object.entries(labels).map(([languagecode, description]) => ({
    name: 'label',
    attrs: { description, languagecode },
    children: [],
    text: '',
  })),
});

// The names, collection names and descriptions that a definition update gave a table of the platform or of a source.
const editedLabelsOf = (state, logical) => state.dataverse?.tableFacts?.[logical]?.labels;
const TABLE_LABEL_NODES = [
  ['DisplayName', 'LocalizedNames', 'LocalizedName'],
  ['DisplayCollectionName', 'LocalizedCollectionNames', 'LocalizedCollectionName'],
  ['Description', 'Descriptions', 'Description'],
];
const tableLabelsXml = (labels) =>
  TABLE_LABEL_NODES.map(([name, list, item]) => labelRows(list, labels[name], item)).join('');
function tableLabels(state, mapping, logical) {
  const [own, edited] = [mapping.dataverseMetadata?.labels, editedLabelsOf(state, logical)];
  return Object.fromEntries(TABLE_LABEL_NODES.map(([name]) => [name, { ...own?.[name], ...edited?.[name] }]));
}

// Those labels in place of the ones the source states; a language that was not changed stays.
function applyEditedLabels(entity, edited) {
  if (!edited) return;
  const header = headerOf(entity),
    shown = child(entity, 'Name');
  if (shown && edited.DisplayName?.[DEFAULT_LCID]) shown.attrs.LocalizedName = edited.DisplayName[DEFAULT_LCID];
  const lists = TABLE_LABEL_NODES.map(([name, list, item]) => {
    const node = child(header, list) ?? { name: list, attrs: {}, children: [], text: '' };
    for (const [languagecode, description] of Object.entries(edited[name] ?? {})) {
      const stated = node.children.find((label) => label.attrs.languagecode === languagecode);
      if (stated) stated.attrs.description = description;
      else node.children.push({ name: item, attrs: { description, languagecode }, children: [], text: '' });
    }
    return node;
  });
  header.children = [
    ...lists.filter((node) => node.children.length || header.children.includes(node)),
    ...header.children.filter((node) => !lists.includes(node)),
  ];
}

// A column's option list as the option actions left it (column-options.mjs), in place of the one the source states.
function applyEditedOptions(entity, edits) {
  for (const attribute of child(headerOf(entity), 'attributes')?.children ?? []) {
    const edit = edits?.[lower(childText(attribute, 'LogicalName') ?? attribute.attrs.PhysicalName)];
    if (!edit) continue;
    const [[key, items]] = Object.entries(edit);
    const list = containerOf(containerOf(attribute, 'optionset'), key);
    const itemName = { options: 'option', statuses: 'status', states: 'state' }[key];
    list.children = items.map((item) => {
      const value = String(item.value);
      const stated = list.children.find((node) => node.attrs.value === value);
      const labels = labelsNode(item.labels ?? { [DEFAULT_LCID]: item.label });
      return {
        name: itemName,
        attrs: { ...stated?.attrs, value, ...(item.state === undefined ? {} : { state: String(item.state) }) },
        children: [labels, ...(stated?.children ?? []).filter((node) => node.name !== 'labels')],
        text: '',
      };
    });
  }
}

// The columns the metadata API added to a table that a source defines.
function sourceTableChangesXml(state, mapping, logical, entity, members, formulas) {
  const stated = new Set(
    (child(headerOf(entity), 'attributes')?.children ?? []).map((attribute) =>
      lower(childText(attribute, 'LogicalName') ?? attribute.attrs.PhysicalName),
    ),
  );
  const isFileName = (name) => mapping.fields[/^(.+)_name$/.exec(name)?.[1]]?.dataverseType === 'file'; // comes with its file
  const added = [
    ...Object.keys(state.dataverse?.customColumns?.[logical] ?? {}).filter(
      (name) => !isFileName(name) && ATTRIBUTE_ODATA[mapping.fields?.[name]?.dataverseType] !== undefined,
    ),
    ...members.filter((name) => isExportedLookup(name, mapping.fields?.[name])),
  ].filter((name) => !stated.has(name));
  return `<Entity><EntityInfo><entity Name="${esc(headerOf(entity)?.attrs.Name ?? logical)}"><attributes>${added
    .map((name) => attributeXml(mapping, logical, name, { formulas }))
    .join('')}</attributes></entity></EntityInfo></Entity>`;
}

// The member rows that have a root component in an export (recorded 2026-12-24, two runs; 29, 60, 91 and 92 from exports). A
// view stands under its table, and an environment variable, a masking rule, a custom API and a connection reference in files
// or nodes of their own: none of these has a line.
const ROW_ROOT_TYPES = new Set([20, 29, 60, 61, 62, 70, 80, 91, 92]);
const ROW_TYPES = new Set(Object.values(RECORD_COMPONENT_TYPE));
const isRootType = (type) => ROW_ROOT_TYPES.has(type) || !ROW_TYPES.has(type);
// The ones named by their schema name alone, with their table and its name. A plug-in assembly has its full name beside its
// id, and every other row its id only.
const NAMED_ROOTS = new Map([
  [61, ['webresource', (row) => row.name]],
  [62, ['sitemap', (row) => row.sitemapnameunique ?? row.appmoduleuniquename]],
  [80, ['appmodule', (row) => row.uniquename]],
]);
const ASSEMBLY_TYPE = 91;
const rootXml = ({ type, id, schemaName, behavior }) => {
  const idXml = id && !(schemaName && NAMED_ROOTS.has(type)) ? ` id="${esc(id)}"` : '';
  const nameXml = schemaName ? ` schemaName="${esc(schemaName)}"` : '';
  // Dataverse writes a form without a behaviour.
  const behaviorXml = type === FORM_TYPE && behavior == null ? '' : ` behavior="${behavior ?? 0}"`;
  return `<RootComponent type="${type}"${idXml}${nameXml}${behaviorXml} />`;
};
// A root component is stated by its id, by its name or by both: either one tells that two are the same.
const rootKeys = (item) =>
  [item.schemaName, item.id].filter(Boolean).map((name) => `${item.type}|${lower(name).replace(/[{}]/g, '')}`);
const rootsByKey = (roots) => new Map(roots.flatMap((root) => rootKeys(root).map((key) => [key, root])));
const sameRoot = (byKey, item) =>
  rootKeys(item)
    .map((key) => byKey.get(key))
    .find(Boolean);

// The root components a source or an imported solution.xml states (with their behaviour), then the ones added since. A stated
// one takes the id and the present name of the member it is.
function withStatedRoots(stated, roots) {
  const members = rootsByKey(roots);
  const present = stated.map((item) => {
    const member = sameRoot(members, item);
    if (!member) return item;
    const renamed = member.schemaName && lower(member.schemaName) !== lower(item.schemaName);
    const behavior = item.type === 1 ? member.behavior : item.behavior;
    return { ...item, id: item.id ?? member.id, schemaName: renamed ? member.schemaName : item.schemaName, behavior };
  });
  const seen = new Set();
  const first = (item) => {
    const keys = rootKeys(item);
    const known = keys.some((key) => seen.has(key));
    for (const key of keys) seen.add(key);
    return !known;
  };
  return [...present, ...roots].filter(first).map(rootXml);
}

const statedRoots = (data) =>
  parseSchemaDocument(data.toString('utf8'), { name: 'solution.xml' }).solution?.rootComponents ?? [];
const isManifest = ({ name }) => /^(?:Other\/)?solution\.xml$/i.test(name);

// The root components of the imports a solution came with. The types a solution's membership has are listed from it; what an
// import stated of them is used for the ones that are still members.
function importedRoots(entries, roots) {
  const members = rootsByKey(roots);
  return entries
    .filter(isManifest)
    .flatMap(({ data }) => statedRoots(data))
    .filter((item) => !MEMBER_ROOT_TYPES.has(item.type) || sameRoot(members, item));
}

const XML_HEAD = '<?xml version="1.0" encoding="utf-8"?>';

const imageConfigsXml = (mapping, logical, columns) =>
  columns
    .filter(
      (name) => mapping.fields?.[name]?.dataverseType === 'image' && mapping.fields[name].canStoreFullImage === true,
    )
    .map(
      (name) =>
        `<AttributeImageConfig>${el('attributelogicalname', name)}${el('parententitylogicalname', logical)}${el('canstorefullimage', 1)}</AttributeImageConfig>`,
    );

// A column whose table is not in the solution: the table comes with this column only, and the root component says that its
// other parts are left out (Learn "Solution Component", rootcomponentbehavior 1).
function addColumnsOfOtherTables(state, attributes, tables, { roots, entities, source, formulas, imageConfigs }) {
  for (const [logical, columns] of attributes) {
    const mapping = state.mappings?.[logical];
    if (!mapping || tables.has(logical) || source?.tables.has(logical)) continue;
    const nodes = memberColumnsXml(mapping, logical, columns, formulas);
    if (!nodes.length) continue;
    const label = tableLabels(state, mapping, logical).DisplayName[DEFAULT_LCID] ?? logical;
    entities.push(
      `<Entity><Name LocalizedName="${esc(label)}" OriginalName="${esc(logical)}" /><EntityInfo><entity Name="${esc(logical)}"><attributes>${nodes.join('')}</attributes></entity></EntityInfo></Entity>`,
    );
    imageConfigs.push(...imageConfigsXml(mapping, logical, columns));
    roots.push({ type: 1, schemaName: logical, behavior: 1 });
  }
}

function addArchiveTable(state, { logical, behavior }, intersect, attributes, parts) {
  const { roots, entities, source, formulas, imageConfigs } = parts;
  const mapping = state.mappings?.[logical];
  if (!mapping || intersect.tables.has(logical)) return;
  const members = attributes.get(lower(logical)) ?? [];
  const sourced = source?.tables.get(lower(logical));
  const primary = lower(mapping.nameColumn ?? '');
  const columns = primary && !members.includes(primary) ? [primary, ...members] : members;
  entities.push(
    sourced
      ? sourceTableChangesXml(state, mapping, logical, sourced, members, formulas)
      : entityXml(state, mapping, logical, columns, formulas),
  );
  imageConfigs.push(...imageConfigsXml(mapping, logical, columns));
  roots.push({ type: 1, schemaName: logical, behavior });
}

function addSolutionArchiveComponent(state, entry, intersect, attributes, parts) {
  const { roots, relationships, optionSets, source, declared } = parts;
  const key = `${entry.kind}|${lower(entry.logical)}|${lower(entry.name ?? '')}`;
  if (intersect.seen.has(key)) return;
  intersect.seen.add(key);
  if (entry.kind === 'entity') {
    // Without its other parts the table has only its own members: its columns and views (addColumnsOfOtherTables, viewList).
    if (entry.behavior === 1) roots.push({ type: 1, schemaName: entry.logical, behavior: 1 });
    else addArchiveTable(state, entry, intersect, attributes, parts);
  } else if (entry.kind === 'relationship') {
    const sides = relationshipSides(state, entry.name);
    if (!sides.length || source?.relationships.has(lower(entry.name))) return;
    relationships.push(relationshipXml(state, entry.name, sides));
    roots.push({ type: 10, schemaName: entry.name });
  } else if (entry.kind === 'optionset') {
    const set = state.dataverse?.globalOptionSets?.[entry.logical] ?? declared.get(lower(entry.logical));
    if (!set) return;
    if (!source?.choices.has(lower(set.name))) optionSets.push(optionSetXml(set));
    roots.push({ type: 9, schemaName: set.name });
  }
}

// The names in the root components of member rows, for the types that have one: (type, id) -> name.
function rootNames(rowsOf) {
  const names = new Map();
  const namesOf = (table, nameOf) => new Map(rowsOf(table).map((row) => [lower(row[`${table}id`]), nameOf(row)]));
  return (type, id) => {
    if (type !== ASSEMBLY_TYPE && !NAMED_ROOTS.has(type)) return undefined;
    if (!names.has(type)) {
      names.set(type, namesOf(...(NAMED_ROOTS.get(type) ?? ['pluginassembly', assemblyFullName])));
    }
    return names.get(type).get(lower(id));
  };
}
const MEMBER_ROOT_TYPES = new Set([1, 9, 10, 29, 60, 61, 62, 80]);
function addSolutionMemberRoots(store, solutionId, roots) {
  const { state } = store,
    rowsOf = (table) => store.tableRows(table, { readOnly: true }),
    nameOf = rootNames(rowsOf);
  for (const member of state.tables.solutioncomponent ?? []) {
    if (!sameGuid(member.solutionid, solutionId) || !ROW_ROOT_TYPES.has(member.componenttype)) continue;
    if (isDeletedSecurity(state, member.componenttype, member.objectid)) continue;
    if (isSourceSecurity(state, solutionId, member.componenttype, member.objectid)) continue;
    if (isDeletedRecord({ state, rowsOf }, member.componenttype, member.objectid)) continue;
    if (member.componenttype === RECORD_COMPONENT_TYPE.appmodule && !isPublishedApp(state, member.objectid)) continue;
    roots.push({
      type: member.componenttype,
      id: `{${member.objectid}}`,
      schemaName: nameOf(member.componenttype, member.objectid),
    });
  }
}

// The columns that a table in the solution with all its parts brings to the export although they are no members: the ones that a
// request or an import added or changed, but not one that only a managed solution defines. A lookup needs its relationship,
// which is a member of its own.
function wholeTableColumns(api, logical, relationships) {
  const { state } = api.store;
  const mapping = state.mappings?.[logical];
  if (!mapping) return [];
  const noted = Object.values(state.dataverse?.solutionComponents ?? {})
    .flat()
    .filter((entry) => entry.kind === 'attribute' && lower(entry.logical) === logical)
    .map((entry) => lower(entry.name));
  const added = Object.entries(state.dataverse?.customColumns?.[logical] ?? {})
    .filter(([, field]) => field.columnMetadata?.isCustomField !== false)
    .map(([name]) => name);
  const hasRelationship = (name) =>
    Object.entries(mapping.relationships ?? {}).some(
      ([nav, rel]) => !rel.many && rel.from === name && relationships.has(lower(rel.schemaName ?? `${logical}_${nav}`)),
    );
  return [...new Set([...added, ...noted])].filter((name) => {
    const field = mapping.fields?.[name];
    if (!field || mapping.fields[/^(.+)_name$/.exec(name)?.[1]]?.dataverseType === 'file') return false; // comes with its file
    if (LOOKUPS.has(field.dataverseType) && !hasRelationship(name)) return false;
    const layer = managedLayerOf(api, 'attribute', logical, name);
    return !layerStack(layer).length || activeOnTop(api, layer);
  });
}

// The archive for one solution: the components of the Solution source it was loaded from, and the ones recorded by the metadata
// writes that named it.
async function buildSolutionArchive(api, row, { managed = false } = {}) {
  // Dataverse exports no installed managed solution, whichever kind of archive is asked for (recorded from a live export).
  if (row.ismanaged === true)
    throw new DataError(
      'An error occurred while exporting a solution. Managed solutions cannot be exported.',
      400,
      'BadRequest',
      { innerCode: '0x80048036' },
    );
  const source = await readExportSource(api, row); // the state is read after it: the rest is one synchronous step
  const { state } = api.store;
  const publisher = rowsOf({ state }, 'publisher').find((p) => sameGuid(p.publisherid, row.publisherid));
  const parent = rowsOf({ state }, 'solution').find((s) => sameGuid(s.solutionid, row.parentsolutionid));
  const entries = entriesOfSolution(state, row.solutionid); // the solution's own membership rows (a patch exports its own components)
  const intersect = new Set(
    Object.values(state.mappings ?? {}).flatMap((m) =>
      Object.values(m.relationships ?? {})
        .map((r) => r.intersect?.entity)
        .filter(Boolean),
    ),
  );
  const attributes = new Map();
  for (const entry of entries)
    if (entry.kind === 'attribute')
      attributes.set(lower(entry.logical), [...(attributes.get(lower(entry.logical)) ?? []), lower(entry.name)]);
  const tables = new Set(
    entries.filter(({ kind, behavior }) => kind === 'entity' && behavior !== 1).map(({ logical }) => lower(logical)),
  );
  const relationshipNames = new Set(
    entries.filter(({ kind }) => kind === 'relationship').map(({ name }) => lower(name)),
  );
  const wholeTables = new Set(
    entries.filter(({ kind, behavior }) => kind === 'entity' && !behavior).map(({ logical }) => lower(logical)),
  );
  for (const logical of wholeTables) {
    const columns = wholeTableColumns(api, logical, relationshipNames);
    attributes.set(logical, [...new Set([...(attributes.get(logical) ?? []), ...columns])]);
  }
  const roots = [],
    entities = [],
    relationships = [],
    optionSets = [],
    imageConfigs = [],
    formulas = new Map();
  const declared = declaredSets(api);
  const seen = new Set();
  const uniqueEntries = { seen, tables: intersect };
  const parts = { roots, entities, relationships, optionSets, source, declared, imageConfigs, formulas };
  for (const entry of entries) addSolutionArchiveComponent(state, entry, uniqueEntries, attributes, parts);
  addColumnsOfOtherTables(state, attributes, tables, parts);
  addSolutionMemberRoots(api.store, row.solutionid, roots);
  latestSolutionAssetEntries(state, row.solutionid); // verify every persisted entry before exporting
  const retained = solutionAssetLayers(state, { solutionIds: [row.solutionid] }).flatMap((layer) =>
    layer.entries.map((entry) => ({ name: entry.name, data: Buffer.from(entry.content, 'base64') })),
  );
  const payload = retained.filter(
    (entry) => !/^(?:solution\.xml|\[Content_Types\]\.xml|Other\/Solution\.xml)$/i.test(entry.name),
  );
  const imported = importedRoots(retained, roots).filter(
    ({ type, id }) => !isDeletedSecurity(state, type, id, row.solutionid),
  );
  const isDeletedSource = deletedSecurityOf(source?.root, state, row.solutionid);
  const stated = [...(source?.roots ?? []).filter((item) => !isDeletedSource(item)), ...imported].filter(({ type }) =>
    isRootType(type),
  );
  // The root attributes, the SolutionManifest members (Publisher members too) and MissingDependencies are as a Dataverse export
  // writes them. MissingDependencies stays empty: no dependency is computed at export (RetrieveMissingDependencies does that).
  const manifest = `${XML_HEAD}<ImportExportXml version="9.2.0.0" SolutionPackageVersion="9.2" languagecode="${DEFAULT_LCID}" generatedBy="Mirage" xmlns:xsi="${XSI}" OrganizationVersion="${ORG_VERSION}" OrganizationSchemaType="Standard" CRMServerServiceabilityVersion="${ORG_VERSION}"><SolutionManifest>${[
    el('UniqueName', row.uniquename),
    labelRows('LocalizedNames', { [DEFAULT_LCID]: row.friendlyname ?? row.uniquename }, 'LocalizedName'),
    labelRows('Descriptions', row.description ? { [DEFAULT_LCID]: row.description } : {}, 'Description'),
    parent ? el('ParentUniqueName', parent.uniquename) : '', // of a patch (recorded 2026-12-24, two runs)
    el('Version', row.version ?? DEFAULT_VERSION),
    el('Managed', managed ? 1 : 0),
    `<Publisher>${[
      el('UniqueName', publisher?.uniquename ?? 'mirage'),
      labelRows(
        'LocalizedNames',
        { [DEFAULT_LCID]: publisher?.friendlyname ?? publisher?.uniquename ?? 'Mirage' },
        'LocalizedName',
      ),
      labelRows('Descriptions', {}, 'Description'),
      nilEl('EMailAddress', publisher?.emailaddress),
      nilEl('SupportingWebsiteUrl', publisher?.supportingwebsiteurl),
      el('CustomizationPrefix', publisher?.customizationprefix ?? 'new'),
      el('CustomizationOptionValuePrefix', publisher?.customizationoptionvalueprefix ?? 10000),
    ].join('')}</Publisher>`,
    `<RootComponents>${withStatedRoots(stated, roots).join('')}</RootComponents>`,
    '<MissingDependencies />',
  ].join('')}</SolutionManifest></ImportExportXml>`;
  // customizations.xml members in a Dataverse export's order. The ones the simulator does not model are written empty.
  const empty = (name) => `<${name} />`;
  const customizations = `${XML_HEAD}<ImportExportXml xmlns:xsi="${XSI}" OrganizationVersion="${ORG_VERSION}" OrganizationSchemaType="Standard" CRMServerServiceabilityVersion="${ORG_VERSION}">${[
    `<Entities>${entities.join('')}</Entities>`,
    empty('Roles'),
    empty('Workflows'),
    empty('FieldSecurityProfiles'),
    empty('Templates'),
    empty('EntityMaps'),
    `<EntityRelationships>${relationships.join('')}</EntityRelationships>`,
    empty('OrganizationSettings'),
    `<optionsets>${optionSets.join('')}</optionsets>`,
    empty('CustomControls'),
    empty('EntityDataProviders'),
    imageConfigs.length ? `<AttributeImageConfigs>${imageConfigs.join('')}</AttributeImageConfigs>` : '',
    `<Languages><Language>${DEFAULT_LCID}</Language></Languages>`,
  ].join('')}</ImportExportXml>`;
  const types = `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml" /></Types>`;
  const files = mergeSolutionCustomizationEntries(payload, customizations, state, {
    sourceRoot: source?.root,
    sourceFiles: source?.files,
    solutionId: row.solutionid,
    diagnostic: api.diagnostic,
    writeRecords: (root, present) =>
      writeJoinedRecords(root, present, {
        state,
        solution: row,
        wholeTables,
        rowsOf: (table) => api.store.tableRows(table, { readOnly: true }),
        contentOf: (item) => contentOf(api, item),
      }),
  });
  for (const formula of formulas.values())
    if (!files.some(({ name }) => lower(name) === lower(formula.name))) files.push(formula);
  return zipOf([
    { name: '[Content_Types].xml', data: Buffer.from(types, 'utf8') },
    { name: 'solution.xml', data: Buffer.from(manifest, 'utf8') },
    ...files,
  ]);
}

// ---- Import
// Read the archive with the Solution reader, then create the components through the metadata create functions.

const NS_NAME = (labels, fallback) => (labels && Object.keys(labels).length ? labels : { [DEFAULT_LCID]: fallback });
const blockOf = (labels) => ({
  LocalizedLabels: Object.entries(labels ?? {}).map(([code, Label]) => ({ Label, LanguageCode: Number(code) })),
});

// `parameters`: the ComponentParameters of the request, which go with the archive through each kind of import.
function readArchive(base64, parameters) {
  try {
    return { ...readArchiveParts(base64), given: componentParameters(parameters) };
  } catch (error) {
    // The XML reader refuses a damaged or DOCTYPE-carrying component file with a plain error.
    throw error instanceof DataError ? error : invalid(`The solution file is invalid: ${error.message}`);
  }
}

// Adds what other parts of the archive state about a column: the definition of a formula, calculated or rollup column, in a
// file of its own, and whether an image column stores the full image (AttributeImageConfigs).
function completeAttributes(documents) {
  const withFormula = solutionFormulaResolver(documents, []);
  const images = new Map(
    documents
      .flatMap((doc) => doc.facts.imageConfigs ?? [])
      .map((config) => [`${config.entity}.${config.attribute}`, config.canStoreFullImage]),
  );
  for (const entity of documents.flatMap((doc) => doc.facts.entities ?? []))
    entity.attributes = entity.attributes.map((attribute) => {
      const complete = withFormula(entity.logicalName, attribute),
        full = images.get(`${entity.logicalName}.${attribute.name}`);
      return attribute.type === 'image' && full !== undefined ? { ...complete, canStoreFullImage: full } : complete;
    });
}

function readArchiveParts(base64) {
  if (typeof base64 !== 'string' || !base64.trim())
    throw invalid('CustomizationFile is required and must be a base64 solution zip.');
  let docs, assetEntries;
  try {
    assetEntries = readSolutionAssetEntries(Buffer.from(base64, 'base64'));
    docs = solutionAssetDocuments(assetEntries);
  } catch (_error) /* NOSONAR: error intentionally ignored */ {
    // Invalid archive details are intentionally hidden behind the stable bad-zip response.
    throw new DataError(
      'The solution file is invalid. The compressed file must contain the following files at its root: solution.xml, customizations.xml, and [Content_Types].xml.',
      400,
      '0x80048060',
    ); // ImportCustomizationsBadZipFileError
  }
  const archive = {
    manifest: null,
    entities: [],
    relationships: [],
    optionSets: [],
    assetEntries,
    payloadComponents: [],
    inventory: [],
  };
  for (const entry of assetEntries) {
    // Binary web resources and plug-in assemblies remain opaque. Only XML
    // component declarations are read; declarations/entities are rejected.
    if (
      /(?:^|\/)(?:customizations\.xml|Entities\/.*\.xml|AppModules\/.*\.xml|AppModuleSiteMaps\/.*\.xml|Workflows\/.*\.xml|WebResources\/[^/]+\.xml)$/i.test(
        entry.name,
      )
    )
      archive.payloadComponents.push(...solutionDocumentComponents(entry.data.toString('utf8'), entry));
  }
  const documents = docs.map((doc) => ({ ...doc, file: doc.name, ...parseZipDocument(doc.xml, doc) }));
  completeAttributes(documents);
  archive.documents = documents;
  archive.variables = archiveVariables(documents);
  for (const doc of documents) {
    const { facts } = doc;
    if (facts.solution) archive.manifest = { solution: facts.solution, xml: doc.xml };
    archive.entities.push(...(facts.entities ?? []));
    archive.relationships.push(...(facts.relationships ?? []));
    archive.optionSets.push(...(facts.optionSets ?? []));
    archive.inventory.push(
      ...(facts.inventory ?? []).filter((record) =>
        ['role', 'fieldsecurityprofile', 'maskingrule', 'attributemaskingrule'].includes(record.component),
      ),
    );
  }
  if (!archive.manifest?.solution.uniqueName) throw invalid('The solution file has no solution.xml with a UniqueName.');
  const root = parseSolutionXml(archive.manifest.xml, { recover: true });
  const manifest = child(root, 'SolutionManifest') ?? root;
  const publisher = child(manifest, 'Publisher');
  archive.solution = {
    uniqueName: archive.manifest.solution.uniqueName,
    friendlyName: pickLabel(labelsOf(child(manifest, 'LocalizedNames')), DEFAULT_LCID),
    version: archive.manifest.solution.version ?? DEFAULT_VERSION,
    managed: archive.manifest.solution.managed === '1',
    description: pickLabel(labelsOf(child(manifest, 'Descriptions')), DEFAULT_LCID),
    publisher: {
      uniqueName: childText(publisher, 'UniqueName'),
      friendlyName: pickLabel(labelsOf(child(publisher, 'LocalizedNames')), DEFAULT_LCID),
      customizationPrefix: childText(publisher, 'CustomizationPrefix'),
      optionValuePrefix: Number(childText(publisher, 'CustomizationOptionValuePrefix')) || undefined,
    },
  };
  return archive;
}

// Columns the import creates: the supported types, excluding Dataverse's own columns and lookups (relationships make those).
function importableAttributes(entity) {
  return entity.attributes.filter(
    (a) =>
      a.isCustomField !== false &&
      !SYSTEM_COLUMNS.has(a.name) &&
      !a.attributeOf &&
      ATTRIBUTE_ODATA[a.type] !== undefined,
  );
}

// A file or image column: its size limit (0 on a file column is the default, as when the column is created), and what an
// image column stores.
const DEFAULT_FILE_KB = 32768;
function mediaBody(a, body) {
  if (a.maxSizeInKB) body.MaxSizeInKB = a.maxSizeInKB;
  else if (a.maxSizeInKB === 0 && a.type === 'file') body.MaxSizeInKB = DEFAULT_FILE_KB;
  if (a.type !== 'image') return;
  if (a.canStoreFullImage !== undefined) body.CanStoreFullImage = a.canStoreFullImage;
  if (/(?:^|\|)PrimaryImage(?:\||$)/i.test(a.displayMask ?? '')) body.IsPrimaryImage = true;
}

// The options a column's definition writes, with their colour and description.
const optionBody = (option) => ({
  Label: blockOf(option?.labels),
  ...(option?.color ? { Color: option.color } : {}),
  ...(option?.descriptionLabels ? { Description: blockOf(option.descriptionLabels) } : {}),
});

function choiceBody(a, body) {
  if (a.optionSetName && !a.optionSet) body[IMPORTED_GLOBAL_SET] = a.optionSetName;
  else
    body.OptionSet = {
      Options: (a.optionSet?.options ?? []).map((option) => ({ Value: option.value, ...optionBody(option) })),
    };
  const value = Number(a.appDefaultValue);
  if (a.type === 'picklist' && a.appDefaultValue && Number.isInteger(value)) body.DefaultFormValue = value;
}
function booleanBody(a, body) {
  const option = (value) => optionBody(a.optionSet?.options?.find((o) => o.value === value));
  body.OptionSet = { TrueOption: option(1), FalseOption: option(0) };
  if (['0', '1'].includes(a.appDefaultValue)) body.DefaultValue = a.appDefaultValue === '1';
}
function lengthBody(a, body) {
  if (a.maxLength != null) body.MaxLength = a.maxLength;
}
function textBody(a, body) {
  lengthBody(a, body);
  body.FormatName = { Value: a.format ?? 'Text' };
  if (a.autoNumberFormat) body.AutoNumberFormat = a.autoNumberFormat;
}
function rangeBody(a, body) {
  if (a.minValue != null) body.MinValue = a.minValue;
  if (a.maxValue != null) body.MaxValue = a.maxValue;
}
function precisionBody(a, body) {
  rangeBody(a, body);
  if (a.precision != null) body.Precision = a.precision;
}
function moneyBody(a, body) {
  precisionBody(a, body);
  if (a.precisionSource != null) body.PrecisionSource = a.precisionSource;
}
function dateBody(a, body) {
  body.Format = a.format ?? 'DateAndTime';
  body.DateTimeBehavior = { Value: a.dateTimeBehavior ?? BEHAVIOR_NAME[1] };
}
// An export states the storage size of an image as its MaxLength and the limit of a file or image as MaxValue, so each type
// takes only the properties it defines.
const TYPE_BODY = {
  nvarchar: textBody,
  memo: lengthBody,
  ntext: lengthBody,
  int: rangeBody,
  bigint: rangeBody,
  decimal: precisionBody,
  float: precisionBody,
  money: moneyBody,
  datetime: dateBody,
  picklist: choiceBody,
  multiselectpicklist: choiceBody,
  bit: booleanBody,
  file: mediaBody,
  image: mediaBody,
};

function attributeBody(a, primary) {
  const body = {
    '@odata.type': `#Microsoft.Dynamics.CRM.${ATTRIBUTE_ODATA[a.type]}AttributeMetadata`,
    SchemaName: a.schemaName ?? a.name,
    DisplayName: blockOf(NS_NAME(a.labels, a.name)),
    Description: blockOf(a.descriptionLabels ?? {}),
    RequiredLevel: a.requiredLevel ?? 'none',
  };
  if (primary) body.IsPrimaryName = true;
  if (a.isSecured !== undefined) body.IsSecured = a.isSecured;
  if (a.isAuditEnabled !== undefined) body.IsAuditEnabled = { Value: a.isAuditEnabled };
  TYPE_BODY[a.type]?.(a, body);
  return body;
}

function entityBody(entity, attributes) {
  const primaryFact =
    entity.attributes.find((a) => a.name === entity.primaryNameAttribute) ??
    entity.attributes.find((a) => a.isPrimaryName);
  if (primaryFact?.type !== 'nvarchar')
    throw invalid(`The table ${entity.logicalName} has no text primary name column.`);
  const primary = attributeBody(primaryFact, true);
  const others = attributes.filter((a) => a.name !== primaryFact.name).map((a) => attributeBody(a, false));
  return {
    '@odata.type': '#Microsoft.Dynamics.CRM.EntityMetadata',
    SchemaName: entity.schemaName ?? entity.logicalName,
    DisplayName: blockOf(NS_NAME(entity.labels, entity.logicalName)),
    DisplayCollectionName: blockOf(NS_NAME(entity.collectionLabels ?? entity.labels, entity.logicalName)),
    Description: blockOf(entity.descriptionLabels ?? {}),
    OwnershipType: /user/i.test(entity.ownership ?? '') ? 'UserOwned' : 'OrganizationOwned',
    IsActivity: entity.isActivity === true,
    HasActivities: false,
    HasNotes: entity.relatedNotes === true,
    ...connectionsBody(entity),
    Attributes: [primary, ...others],
  };
}

const connectionsBody = ({ connections }) =>
  connections === undefined ? {} : { IsConnectionsEnabled: { Value: connections } };

function globalSetBody(set) {
  return {
    Name: set.name,
    OptionSetType: 'picklist',
    DisplayName: blockOf(NS_NAME(set.displayLabels, set.name)),
    Description: blockOf(set.descriptionLabels ?? {}),
    Options: (set.options ?? []).map((o) => ({ Value: o.value, Label: blockOf(o.labels) })),
  };
}

// What a lookup's own attribute states about it: the lookup is created with them.
const lookupBody = (attribute) => ({
  ...(attribute?.schemaName ? { SchemaName: attribute.schemaName } : {}),
  ...(attribute?.labels ? { DisplayName: blockOf(attribute.labels) } : {}),
  ...(attribute?.descriptionLabels ? { Description: blockOf(attribute.descriptionLabels) } : {}),
  ...(attribute?.requiredLevel ? { RequiredLevel: attribute.requiredLevel } : {}),
});

function relationshipBodies(rel, attribute) {
  if (rel.type === 'one-to-many') {
    return {
      kind: 'one-to-many',
      body: {
        SchemaName: rel.schemaName,
        ReferencedEntity: rel.referencedEntity,
        ReferencingEntity: rel.referencingEntity,
        ReferencedAttribute: rel.referencedAttribute,
        ReferencedEntityNavigationPropertyName: rel.referencedNavigation,
        ReferencingEntityNavigationPropertyName: rel.referencingNavigation,
        IsHierarchical: rel.isHierarchical === true,
        ...(rel.cascade ? { CascadeConfiguration: rel.cascade } : {}),
        Lookup: {
          SchemaName: rel.referencingAttributeSchemaName ?? rel.referencingAttribute,
          LogicalName: rel.referencingAttribute,
          ...lookupBody(attribute),
        },
      },
      entity: rel.referencingEntity,
    };
  }
  return {
    kind: 'many-to-many',
    body: {
      SchemaName: rel.schemaName,
      Entity1LogicalName: rel.entity1,
      Entity2LogicalName: rel.entity2,
      IntersectEntityName: rel.intersectEntity,
      Entity1IntersectAttribute: rel.attribute1,
      Entity2IntersectAttribute: rel.attribute2,
      Entity1NavigationPropertyName: rel.navigation1,
      Entity2NavigationPropertyName: rel.navigation2,
    },
    entity: rel.entity1,
  };
}

// The managed definition of a table, as a layer keeps it: the properties updateTable restores.
const entityLayerBody = (entity) => ({
  DisplayName: blockOf(NS_NAME(entity.labels, entity.logicalName)),
  DisplayCollectionName: blockOf(NS_NAME(entity.collectionLabels ?? entity.labels, entity.logicalName)),
  Description: blockOf(entity.descriptionLabels ?? {}),
  IsActivity: entity.isActivity === true,
  HasNotes: entity.relatedNotes === true,
  ...connectionsBody(entity),
});

// Applies the archive's components in the store (inside the caller's transaction) and returns its members: { kind, logical, name,
// created }. created is true when the import introduced the component (componentOrigin records it). A managed archive also pushes
// its layer onto each component's managed stack (state.dataverse.managedLayers, dataverse-metadata-relationships.mjs): tables and
// columns with their definition, keys and relationships for ownership. The
// incoming definition becomes active when this solution's layer is the top managed layer and no unmanaged customization sits on
// top; OverwriteUnmanagedCustomizations governs only that unmanaged customization (replaced with it, kept on top without it).
function copyOptionSetFacts(set, stored) {
  for (const key of ['introducedVersion', 'isCustomizable', 'externalTypeName', 'parentOptionSetName'])
    if (set[key] !== undefined) stored[key] = structuredClone(set[key]);
  for (const option of stored.options) {
    const source = set.options.find((item) => item.value === option.value);
    for (const key of ['externalValue', 'isHidden', 'color', 'descriptionLabels'])
      if (source?.[key] !== undefined) option[key] = source[key];
  }
}

// An imported choice that exists takes the import's options (addImportedOptions). An unmanaged import changes a choice made
// here only with OverwriteUnmanagedCustomizations.
function applyOptionSets({ api, state, optionSets, log, members, layers, overwrite, rules }) {
  const { becomesTop, unmanagedOnTop, takes } = rules;
  for (const set of optionSets) {
    const declared = declaredSets(api).get(lower(set.name));
    const stored = Object.values(state.dataverse?.globalOptionSets ?? {}).find(
      (item) => lower(item.name) === lower(set.name),
    );
    const existing = Boolean(declared ?? stored);
    let choice = { base: [], options: structuredClone(set.options) };
    let customized = false;
    if (existing && ((declared ?? stored).type ?? 'picklist') === 'picklist' && (layers || overwrite || declared)) {
      customized = Boolean(layers && stored) && unmanagedOnTop('optionset', set.name);
      const replace = !layers || (becomesTop('optionset', set.name) && (overwrite || !customized));
      choice = addImportedOptions(api, { kind: 'optionset', logical: set.name }, set.options, {
        replace,
        last: takes('optionset', set.name),
      });
      customized &&= !replace;
      log.push({ kind: 'optionset', name: set.name, action: 'overwritten' });
    } else if (existing) {
      choice = null;
      log.push({ kind: 'optionset', name: set.name, action: 'kept' });
    } else {
      createGlobalSet(api, globalSetBody(set), { imported: true });
      // The metadata writer validates the supported writable contract; exported source facts
      // also survive transport without treating read-only metadata as API create parameters.
      copyOptionSetFacts(set, state.dataverse.globalOptionSets[set.name]);
      log.push({ kind: 'optionset', name: set.name, action: 'created' });
    }
    members.push({ kind: 'optionset', logical: set.name, name: null, created: !existing });
    layers?.push({
      kind: 'optionset',
      logical: set.name,
      name: null,
      body: null,
      applied: !customized,
      kept: customized,
      choice,
    });
  }
}

// The names and descriptions that an unmanaged archive states for a table take the place of the table's own (Learn
// "Import solutions": the existing customizations of a component are overwritten). A name or a language
// that the archive leaves out stays. Answers whether one changed.
function overwriteTableLabels(c, key, state, { logicalName: logical, ...entity }) {
  const current = tableLabels(state, state.mappings[logical], logical);
  const stated = {
    DisplayName: entity.labels,
    DisplayCollectionName: entity.collectionLabels,
    Description: entity.descriptionLabels,
  };
  const changed = Object.entries(stated).filter(([name, labels]) =>
    Object.entries(labels ?? {}).some(([language, text]) => current[name][language] !== text),
  );
  if (!changed.length) return false;
  const body = Object.fromEntries(changed.map(([name, labels]) => [name, blockOf(labels)]));
  updateTable({ ...c, headers: { ...c.headers, 'MSCRM.MergeLabels': 'true' } }, key, body);
  return true;
}

function applyEntityTable({ c, state, entity, attributes, replaces, takes, managed, log }) {
  const logical = entity.logicalName;
  const key = `LogicalName='${logical}'`;
  const existed = state.mappings[logical] !== undefined;
  const outcome = new Map(attributes.map((a) => [a.name, 'created']));
  const tableReplaced =
    existed &&
    managed &&
    replaces('entity', logical) &&
    state.mappings[logical].dataverseMetadata?.createdByMetadataApi === true;
  if (!existed) {
    createTable(c, entityBody(entity, attributes));
    log.push({ kind: 'entity', name: logical, action: 'created' });
    return { existed, outcome, tableReplaced, key };
  }
  if (tableReplaced) updateTable(c, key, entityLayerBody(entity));
  const renames = !managed || (takes('entity', logical) && !tableReplaced);
  const relabeled = renames && overwriteTableLabels(c, key, state, entity);
  log.push({ kind: 'entity', name: logical, action: tableReplaced || relabeled ? 'overwritten' : 'kept' });
  const mapping = state.mappings[logical];
  const previous = new Map(attributes.map((a) => [a.name, localOptions(c.api, logical, a.name)]));
  for (const a of attributes) {
    const exists = Object.hasOwn(mapping.fields ?? {}, a.name);
    if (exists && !replaces('attribute', logical, a.name)) {
      outcome.set(a.name, 'kept');
      log.push({ kind: 'attribute', name: `${logical}.${a.name}`, action: 'kept' });
      continue;
    }
    const primary = mapping.fields?.[a.name]?.columnMetadata?.isPrimaryName === true;
    replaceColumn(c, key, a.name, attributeBody(a, primary));
    outcome.set(a.name, exists ? 'overwritten' : 'created');
    log.push({ kind: 'attribute', name: `${logical}.${a.name}`, action: exists ? 'overwritten' : 'created' });
  }
  return { existed, outcome, tableReplaced, key, previous };
}

// The columns of an imported table that bring a list of options.
const importedChoices = (entity) =>
  entity.attributes
    .filter(({ type }) => type !== 'bit')
    .map(({ name, optionSet, type }) => ({ name, options: optionSet?.[OPTION_LIST[type]] }))
    .filter(({ options }) => options?.length);

// The options of the import's choice, status and status reason columns, by column, as their managed layers keep them. A column
// that existed keeps the options the import does not have. The import creates no system column, but brings its options too.
function applyColumnOptions({ api, entity, table, managed, replaces, unmanagedOnTop }) {
  const logical = entity.logicalName;
  const choices = new Map();
  for (const { name, options } of importedChoices(entity)) {
    const system = !table.outcome.has(name);
    const before = system && table.existed ? localOptions(api, logical, name) : table.previous?.get(name);
    if (system && table.existed && !before) continue;
    const replace = system ? replaces('attribute', logical, name) : table.outcome.get(name) !== 'kept';
    // Read before the options change: that change is no customization.
    const kept = !replace && unmanagedOnTop('attribute', logical, name);
    if (before && (managed || replace))
      choices.set(name, {
        ...addImportedOptions(api, { kind: 'attribute', logical, name }, options, { before, replace }),
        kept,
        system,
      });
    else if (!before) choices.set(name, { base: [], options: structuredClone(options), kept: false, system });
  }
  return choices;
}

function applyEntityProperties(mapping, entity) {
  if (entity.tableType !== undefined) mapping.tableType = entity.tableType;
  if (entity.isVirtual !== undefined) mapping.isVirtual = entity.isVirtual;
  for (const [source, property] of Object.entries({
    dataSourceId: 'DataSourceId',
    dataProviderId: 'DataProviderId',
    changeTrackingEnabled: 'ChangeTrackingEnabled',
    isOptimisticConcurrencyEnabled: 'IsOptimisticConcurrencyEnabled',
    isAuditEnabled: 'IsAuditEnabled',
  }))
    if (entity[source] !== undefined) {
      mapping.dataverseMetadata ??= {};
      mapping.dataverseMetadata[property] = entity[source];
    }
}

const IDENTIFIER = /^[a-z][a-z0-9_]*$/;
function assignNewEntityIdentifiers(state, mapping, entity, logical) {
  if (entity.entitySetName) {
    if (
      Object.entries(state.mappings).some(
        ([name, other]) => name !== logical && lower(other.entitySet) === lower(entity.entitySetName),
      )
    )
      throw invalid(`The entity set ${entity.entitySetName} already exists.`);
    mapping.entitySet = entity.entitySetName;
  }
  // The archive's primary attributes are refused here, inside the import transaction, so a rejected
  // one leaves no table behind.
  for (const attribute of [entity.primaryIdAttribute, entity.primaryNameAttribute])
    if (attribute && !IDENTIFIER.test(attribute))
      throw invalid(`The table ${logical} has an invalid primary attribute.`);
  if (entity.primaryIdAttribute) mapping.idColumn = entity.primaryIdAttribute;
}

function copyEntityAttributeMetadata(state, mapping, logical, attributes, outcome) {
  for (const source of attributes) {
    if (outcome.get(source.name) === 'kept') continue;
    const field = mapping.fields[source.name];
    // A size of 0 stands for the default, which the created column has.
    const { maxSizeInKB, ...facts } = structuredClone(source);
    field.columnMetadata = { ...field.columnMetadata, ...facts, ...(maxSizeInKB ? { maxSizeInKB } : {}) };
    state.dataverse ??= {};
    state.dataverse.customColumns ??= {};
    state.dataverse.customColumns[logical] ??= {};
    state.dataverse.customColumns[logical][source.name] = structuredClone(field);
  }
}

function applyEntityMetadata(state, entity, attributes, outcome, existed, overwrite) {
  const logical = entity.logicalName;
  const mapping = state.mappings[logical];
  if (!existed || overwrite) applyEntityProperties(mapping, entity);
  if (!existed) {
    assignNewEntityIdentifiers(state, mapping, entity, logical);
    if (isElastic(mapping)) for (const name of ['statecode', 'statuscode']) delete mapping.fields[name];
    else addStateColumns(mapping, Object.fromEntries(entity.attributes.map((a) => [a.name, a])));
  }
  copyEntityAttributeMetadata(state, mapping, logical, attributes, outcome);
}

// Answers the names of the keys it created.
function applyEntityKeys(c, key, mapping, entity, logical, members) {
  const created = new Set();
  for (const sourceKey of entity.keys ?? []) {
    const exists = (mapping.alternateKeys ?? []).some((item) => lower(item.name) === lower(sourceKey.name));
    if (!exists)
      createKey(c, key, {
        SchemaName: sourceKey.schemaName ?? sourceKey.name,
        KeyAttributes: sourceKey.attributes,
        DisplayName: blockOf(sourceKey.labels),
      });
    if (!exists) created.add(sourceKey.name);
    members.push({ kind: 'key', logical, name: sourceKey.name, created: !exists });
  }
  return created;
}

function applyEntityLayers({ entity, logical, attributes, choices, table, unmanagedOnTop, isOnlyNamed, layers }) {
  const { outcome, existed, tableReplaced, createdKeys } = table;
  const primary = (attribute) => attribute.name === entity.primaryNameAttribute || attribute.isPrimaryName === true;
  const entityKept = existed && !tableReplaced && unmanagedOnTop('entity', logical);
  // What the archive only names stays whose it is (recorded for a shell).
  if (!(existed && isOnlyNamed('entity', logical)))
    layers.push({
      kind: 'entity',
      logical,
      name: null,
      body: entityLayerBody(entity),
      customizable: entity.isCustomizable !== false,
      applied: !existed || tableReplaced,
      kept: entityKept,
    });
  // Every column of the table takes its layer, the primary name column included (its body keeps IsPrimaryName).
  for (const attribute of attributes) {
    const kept = outcome.get(attribute.name) === 'kept';
    if (kept && isOnlyNamed('attribute', logical, attribute.name)) continue;
    const choice = choices.get(attribute.name);
    layers.push({
      kind: 'attribute',
      logical,
      name: attribute.name,
      body: attributeBody(attribute, primary(attribute)),
      customizable: attribute.isCustomizable !== false,
      applied: !kept,
      kept: choice?.kept ?? (kept && unmanagedOnTop('attribute', logical, attribute.name)),
      choice,
    });
  }
  // A system column has a layer of its options only.
  for (const [name, choice] of choices)
    if (choice.system)
      layers.push({ kind: 'attribute', logical, name, body: null, applied: !choice.kept, kept: choice.kept, choice });
  for (const { name } of entity.keys ?? [])
    if (createdKeys.has(name) || !isOnlyNamed('key', logical, name))
      layers.push({ kind: 'key', logical, name: lower(name), body: null, applied: true, kept: false });
}

function applyEntity({ c, state, entity, managed, overwrite, rules, log, members, layers }) {
  const { replaces, takes, unmanagedOnTop, isOnlyNamed } = rules;
  const logical = entity.logicalName;
  const attributes = importableAttributes(entity);
  const table = applyEntityTable({ c, state, entity, attributes, replaces, takes, managed, log });
  members.push({ kind: 'entity', logical, name: null, created: !table.existed });
  const mapping = state.mappings[logical];
  applyEntityMetadata(state, entity, attributes, table.outcome, table.existed, overwrite || takes('entity', logical));
  const choices = applyColumnOptions({ api: c.api, entity, table, managed, replaces, unmanagedOnTop });
  table.createdKeys = applyEntityKeys(c, table.key, mapping, entity, logical, members);
  for (const attribute of attributes)
    members.push({
      kind: 'attribute',
      logical,
      name: attribute.name,
      created: table.outcome.get(attribute.name) === 'created',
    });
  if (managed) applyEntityLayers({ entity, logical, attributes, choices, table, unmanagedOnTop, isOnlyNamed, layers });
}

function applyEntities({ c, state, entities, relationships, managed, overwrite, rules, log, members, layers }) {
  const intersects = new Set(
    relationships
      .filter((relationship) => relationship.type === 'many-to-many')
      .map((relationship) => relationship.intersectEntity),
  );
  for (const entity of entities) {
    if (entity.isIntersect || intersects.has(entity.logicalName)) continue;
    applyEntity({ c, state, entity, managed, overwrite, rules, log, members, layers });
  }
}

// A relationship of a column the platform creates with the table or the column: an owner, a user who changed the row, a file.
const isPlatformRelationship = (rel, attribute) =>
  rel.type === 'one-to-many' && attribute && (attribute.isCustomField === false || attribute.type === 'file');

// created: the lookup columns this import has created; a later relationship of one adds its table to it.
function createRelationship(api, state, rel, { kind, body, entity }, attribute, created) {
  if (kind === 'one-to-many') {
    const column = `${rel.referencingEntity}.${rel.referencingAttribute}`;
    createOneToMany(api, body, { extend: created.has(column) });
    created.add(column);
    if (attribute) applyLookupFacts(state.mappings[entity].fields[rel.referencingAttribute], attribute);
  } else createManyToMany(api, body);
  copyRelationshipFacts(relationshipSides(state, rel.schemaName), rel);
}

function applyRelationships({ api, state, archive, managed, isOnlyNamed, log, members, layers }) {
  const attributes = new Map(
    archive.entities.flatMap((entity) => entity.attributes.map((a) => [`${entity.logicalName}.${a.name}`, a])),
  );
  const created = new Set();
  for (const rel of archive.relationships) {
    const attribute = attributes.get(`${rel.referencingEntity}.${rel.referencingAttribute}`);
    if (isPlatformRelationship(rel, attribute)) continue;
    const bodies = relationshipBodies(rel, attribute);
    const { entity } = bodies;
    const existed = relationshipSides(state, rel.schemaName).length > 0;
    if (!existed) createRelationship(api, state, rel, bodies, attribute, created);
    log.push({ kind: 'relationship', name: rel.schemaName, action: existed ? 'kept' : 'created' });
    members.push({ kind: 'relationship', logical: entity, name: rel.schemaName, created: !existed });
    if (managed && !(existed && isOnlyNamed('relationship', entity, rel.schemaName)))
      layers.push({
        kind: 'relationship',
        logical: entity,
        name: rel.schemaName,
        body: null,
        applied: true,
        kept: false,
      });
  }
}

// The facts a created lookup has by itself; a Dataverse export states more of it.
const CREATED_LOOKUP_FACTS = new Set([
  'name',
  'schemaName',
  'type',
  'isCustomField',
  'labels',
  'descriptionLabels',
  'requiredLevel',
]);
function applyLookupFacts(field, attribute) {
  field.dataverseType = attribute.type; // a customer column is one by its definition, not by its number of targets
  const label = pickLabel(attribute.labels, DEFAULT_LCID);
  if (label) field.label = label;
  if (Object.keys(attribute).some((fact) => !CREATED_LOOKUP_FACTS.has(fact)))
    field.columnMetadata = structuredClone(attribute);
}

function copyRelationshipFacts(sides, rel) {
  for (const side of sides)
    for (const key of [
      'introducedVersion',
      'isCustomizable',
      'isManaged',
      'isCustomRelationship',
      'isValidForAdvancedFind',
      'relationshipBehavior',
      'securityTypes',
      'associatedMenu',
      'menu1',
      'menu2',
      'cascade',
    ])
      if (rel[key] !== undefined) side.rel[key] = structuredClone(rel[key]);
}

// An update deletes no option: the ones of the version before (`earlier`, its layer) are still this solution's.
function optionsOfLayer(choice, earlier) {
  const values = new Set(choice.options.map((option) => option.value));
  return [...choice.options, ...(earlier?.options ?? []).filter((option) => !values.has(option.value))];
}

// Puts the layer of the solution `ownId` on the stack of a component, or in the place of its former one.
function pushManagedLayer(record, ownId, version, seq, { body, customizable, applied, kept, choice, empties }) {
  const stack = layerStack(record);
  if (empties) record.empties = true;
  const entry = { solutionid: ownId, version, body, customizable, seq };
  const at = ownId ? stack.findIndex((item) => lower(item.solutionid) === lower(ownId)) : -1;
  if (choice) {
    if (!stack.length) Object.assign(record, { base: choice.base, pristine: choice.pristine });
    entry.options = optionsOfLayer(choice, stack[at]);
  }
  if (at >= 0) stack[at] = entry;
  else stack.push(entry);
  if (applied) Object.assign(record, { activeOnTop: false, seq });
  else if (kept) record.activeOnTop = true;
  else record.seq = seq; // a lower layer: what it added is no customization
}

function applyManagedLayers(api, state, archive, ownId, layers) {
  state.dataverse ??= {};
  state.dataverse.managedLayers ??= {};
  const stacks = state.dataverse.managedLayers;
  const seq = lastMetadataSeq(api);
  const version = archive.solution.version ?? null;
  for (const layer of layers) {
    const { kind, logical, name } = layer;
    const id = managedLayerId(api, kind, logical, name);
    const record = (stacks[id] ??= { kind, logical, name, stack: [], activeOnTop: false, seq });
    pushManagedLayer(record, ownId, version, seq, layer);
  }
  projectManagedFlags(api);
}

function apply(api, archive, { overwrite, origin, version, caller }, log) {
  const state = api.store.state;
  const c = { api, origin, version, headers: {}, caller, imported: true };
  const members = [];
  const layers = [];
  const managed = archive.solution.managed === true;
  const ownId =
    (state.tables.solution ?? []).find((s) => lower(s.uniquename) === lower(archive.solution.uniqueName))?.solutionid ??
    null;
  // A managed import takes over the parts that no managed solution has, also without `overwrite` (managed-takeover.mjs).
  const { takes, isOnlyNamed, isMember } = takeoverRules(api, archive);
  const unmanagedOnTop = (kind, logical, name = null) => {
    const layer = managedLayerOf(api, kind, logical, name);
    return layerStack(layer).length ? activeOnTop(api, layer) : !takes(kind, logical, name);
  };
  const becomesTop = (kind, logical, name = null) => {
    const stack = layerStack(managedLayerOf(api, kind, logical, name));
    const at = ownId ? stack.findIndex((entry) => lower(entry.solutionid) === lower(ownId)) : -1;
    return at === -1 || at === stack.length - 1;
  };
  const replaces = (kind, logical, name = null) => {
    if (!managed) return overwrite;
    if (isOnlyNamed(kind, logical, name)) return false;
    return becomesTop(kind, logical, name) && (overwrite || !unmanagedOnTop(kind, logical, name));
  };
  applyOptionSets({
    api,
    state,
    optionSets: archive.optionSets,
    log,
    members,
    layers: managed ? layers : null,
    overwrite,
    rules: { becomesTop, unmanagedOnTop, takes },
  });
  applyEntities({
    c,
    state,
    entities: archive.entities,
    relationships: archive.relationships,
    managed,
    overwrite,
    rules: { replaces, takes, unmanagedOnTop, isOnlyNamed },
    log,
    members,
    layers,
  });
  applyRelationships({ api, state, archive, managed, isOnlyNamed, log, members, layers });
  for (const member of members) member.taken = member.created ? '' : takes(member.kind, member.logical, member.name);
  // The uninstall empties a column of a Solution source that is taken over on its own. A whole table of a source keeps its rows:
  // what Dataverse would do is not recorded.
  for (const layer of layers)
    layer.empties =
      layer.kind === 'attribute' &&
      takes('attribute', layer.logical, layer.name) === 'source' &&
      !takes('entity', layer.logical);
  const own = members.filter((member) => isMember(member));
  if (managed) applyManagedLayers(api, state, archive, ownId, layers);
  return own;
}

// The publisher row of an imported solution: found by unique name or created, then refreshed from the archive.
// Undefined when the archive names no publisher and none is recorded.
function upsertPublisher(store, info) {
  const publisherRows = store.state.tables.publisher;
  let publisher = publisherRows.find((p) => lower(p.uniquename) === lower(info.publisher.uniqueName));
  if (!publisher && info.publisher.uniqueName) {
    publisherRows.push({ publisherid: store.ids.uuid(), uniquename: info.publisher.uniqueName });
    // The stored row, which the values below go to: a paged table keeps a copy of what it takes.
    publisher = publisherRows.at(-1);
  }
  if (publisher) {
    Object.assign(publisher, {
      friendlyname: info.publisher.friendlyName ?? publisher.friendlyname ?? info.publisher.uniqueName,
      customizationprefix: info.publisher.customizationPrefix ?? publisher.customizationprefix,
      customizationoptionvalueprefix: info.publisher.optionValuePrefix ?? publisher.customizationoptionvalueprefix,
    });
  }
  return publisher;
}
// Records a holding solution of a staged upgrade against its base (the marker holdingOf reads).
function recordHoldingBase(dv, solutions, holdingFor, solutionId) {
  const base = solutions.find((s) => lower(s.uniquename) === lower(holdingFor) && s.parentsolutionid == null);
  if (!base) throw baseMissingError(holdingFor);
  dv.holdingSolutions ??= {};
  dv.holdingSolutions[solutionId] = base.solutionid;
}

// The solution and publisher rows, created or updated, and the membership of the imported components.
function recordSolution(api, archive, members) {
  const { store } = api;
  const info = archive.solution;
  const publisher = upsertPublisher(store, info);
  const solutions = store.state.tables.solution;
  let row = solutions.find((s) => lower(s.uniquename) === lower(info.uniqueName));
  if (!row) {
    solutions.push({
      solutionid: idsOf(api).uuid(),
      uniquename: info.uniqueName,
      installedon: stamp(api),
    });
    row = solutions.at(-1); // the stored row, as for the publisher
  }
  Object.assign(row, {
    friendlyname: info.friendlyName ?? info.uniqueName,
    version: info.version,
    ismanaged: info.managed,
    isvisible: row.isvisible ?? true,
    publisherid: publisher?.publisherid ?? null,
    description: info.description ?? null,
    modifiedon: stamp(api),
    createdon: row.createdon ?? stamp(api),
  });
  const behaviors = tableBehaviors(archive.manifest.solution.rootComponents);
  addSolutionComponents(
    api,
    info.uniqueName,
    members.map((member) =>
      member.kind === 'entity' ? { ...member, behavior: behaviors.get(lower(member.logical)) } : member,
    ),
  );
  const keyIds = new Set(
    members
      .filter((member) => member.kind === 'key')
      .map((member) => componentObjectId(member, api.settings.organizationId, store.state.mappings)),
  );
  addMemberRows(
    store,
    row.solutionid,
    componentsOf(store.state, api.settings.organizationId).filter((component) => keyIds.has(component.id)),
  );
  // A component that is created or taken over records its solution (the base layer an uninstall or upgrade removes). The managed
  // layers this import recorded take the solution too.
  const dv = (store.state.dataverse ??= {});
  const origin = (dv.componentOrigin ??= {});
  for (const member of members)
    if (member.created || member.taken === 'unmanaged')
      origin[lower(componentObjectId(member, api.settings.organizationId, store.state.mappings))] = row.solutionid;
  if (archive.holdingFor) recordHoldingBase(dv, solutions, archive.holdingFor, row.solutionid);
  for (const layer of Object.values(dv.managedLayers ?? {}))
    for (const entry of layerStack(layer)) if (entry.solutionid == null) entry.solutionid = row.solutionid;
  return row;
}

// The root of a failed import's log carries the outcome attributes recorded on importjob.data; its elements are Mirage's own.
const failureAttributes = (error, progress) =>
  ` progress="${progress}" processed="true" errorcode="${errorNumber(error)}" succeeded="failure" status="${esc(error.message)}"`;

function importLogXml(solution, log, error, progress) {
  const rows = log
    .map((item) => `<Item kind="${esc(item.kind)}" name="${esc(item.name)}" action="${esc(item.action)}" />`)
    .join('');
  const outcome = error ? ' result="failed"' + failureAttributes(error, progress) : ' result="succeeded"';
  const message = error ? '<Error>' + esc(error.message) + '</Error>' : '';
  return `${XML_HEAD}<ImportLog solution="${esc(solution)}"${outcome}>${rows}${message}</ImportLog>`;
}

// The importjob row: created when the import starts (startedon, createdon), completed with its log and progress; every
// write stamps modifiedon, as the platform's audit columns do.
function writeJob(api, { jobId, archive, log, error, progress }) {
  const rows = api.store.state.tables.importjob;
  const solutionName = archive.solution.uniqueName;
  const solution = api.store.state.tables.solution.find((s) => lower(s.uniquename) === lower(solutionName));
  const now = stamp(api);
  let row = rows.find((r) => sameGuid(r.importjobid, jobId));
  if (!row) {
    rows.push({ importjobid: jobId, startedon: now, createdon: now });
    row = rows.at(-1); // the stored row, as for the publisher
  }
  Object.assign(row, {
    modifiedon: now,
    name: `Import ${solutionName}`,
    data: importLogXml(solutionName, log, error, progress),
    progress,
    solutionname: solutionName,
    solutionid: solution?.solutionid ?? null,
    completedon: error || progress === 100 ? now : null,
  });
  return row;
}

// An imported row is stamped the way a platform import stamps it. A new row keeps the createdon and modifiedon the payload
// supplies (each takes the import time only when the payload leaves it out), and a user-owned row is owned by the importing
// user. An existing row takes the import time as its modifiedon, whatever the payload says. Every row takes the store's next
// row version, so a versionnumber in the payload is never kept.
export function stampImportedRow(store, caller, row, mapping, { existing }) {
  const now = store.recordStamp();
  if (existing) {
    row.modifiedon = now;
  } else {
    row.createdon ??= now;
    row.modifiedon ??= now;
    if (mapping.ownership === 'UserOwned' && caller?.systemuserid) {
      const owner = ownerColumns(store, { id: caller.systemuserid, logical_name: 'systemuser' });
      for (const [name, value] of Object.entries(owner)) row[name] ??= value;
    }
  }
  row.versionnumber = nextRowVersion(store);
  return row;
}

// Refuses custom APIs whose plug-in type neither the organization nor this archive holds. Nothing is refused when the files of
// this archive or of an earlier import do not tell which types they bring (archivePluginTypeIds).
function assertPluginTypes(api, archive) {
  const entries = archive.assetEntries ?? [];
  if (!archive.manifest || !entries.some((entry) => /^customapis\//i.test(entry.name))) return;
  const imported = solutionAssetLayers(api.store.state).flatMap((layer) =>
    layer.entries.map((entry) => ({ name: entry.name, data: Buffer.from(entry.content, 'base64') })),
  );
  const brought = archivePluginTypeIds(entries);
  if (!brought || !archivePluginTypeIds(imported)) return;
  assertImportedPluginTypes({
    solution: archive.holdingFor ?? archive.solution.uniqueName,
    manifest: parseSolutionXml(archive.manifest.xml, { recover: true }),
    entries,
    known: new Set([...api.store.tableRows('plugintype').map((row) => lower(row.plugintypeid)), ...brought]),
  });
}

// Runs one import in one isolated transaction. A throw discards the components and rewinds the change log; the import job
// row records the failure in its own transaction, so the log of a failed run stays readable.
async function importArchive(api, archive, { overwrite, publishWorkflows, jobId, origin, version, caller }) {
  // The option protects customizations from a managed solution; an unmanaged one always overwrites what is there.
  overwrite ||= archive.solution.managed !== true;
  const log = [];
  const revision = api.changes?.current();
  const committedRevision = api.store.revision;
  let created = [];
  try {
    await api.change(() =>
      api.store.transact(
        () => {
          assertPluginTypes(api, archive);
          const members = apply(api, archive, { overwrite, origin, version, caller }, log);
          created = members.filter((member) => member.kind === 'key' && member.created);
          const solution = recordSolution(api, archive, members);
          const files = archive.assetEntries ?? [];
          dropCoveredAssetLayers(api.store.state, solution.solutionid, files);
          appendSolutionAssetLayer(api.store.state, solution.solutionid, files, archive.solution);
          // Security roles, field security profiles and masking rules: the same import as the Solution source seed (dataverse-security.mjs).
          const name = archive.solution.uniqueName;
          const inventory = mergeInventory((archive.inventory ?? []).map((record) => ({ ...record, solution: name })));
          const security = securityDefinitions(inventory, {
            managed: archive.solution.managed === true ? new Set([lower(name)]) : new Set(),
          });
          if (hasSolutionSecurity(security)) {
            addSolutionComponents(api, name, securityComponents(api.settings.organizationId, security));
            api.store.state.dataverse ??= {};
            api.store.state.dataverse.securityDiagnostics = [
              ...importSolutionSecurity(api.store, api.settings.organizationId, security, {
                solutionId: solution.solutionid,
              }),
              ...inventory.flatMap((record) => record.diagnostics ?? []),
            ];
          }
          const plugins = archivePlugins(archive.documents, archive.assetEntries, api.store.observed);
          const components = [
            ...(archive.payloadComponents ?? []),
            ...variableComponents(api.store, archive.variables, archive.given, DEFAULT_LCID),
            ...referenceComponents(api.store, archive.variables, archive.given),
            ...pluginComponents(plugins, registrationOrganization(api), publishWorkflows),
          ];
          applySolutionPayloads(api.store.state, solution.solutionid, components, {
            overwrite,
            definitionOf: standardTableDef,
            entityId: (logical) => metadataIdOf(api, 'entity', logical),
            takes: archive.solution.managed === true ? rowOwners(api) : undefined,
            stamp: (row, mapping, options) => stampImportedRow(api.store, caller, row, mapping, options),
            ids: idsOf(api),
          });
          // The import writes onto mappings where they are and logs nothing for it: the properties of a table that
          // existed, the managed flags, and the columns and facts that the rows of a component table bring.
          mappingsChangedInPlace(api.store);
          addStepMessages(api, plugins);
          writeJob(api, { jobId, archive, log, progress: 100 });
        },
        { isolated: true },
      ),
    );
  } catch (error) {
    await api.store.flushCommittedEvents?.();
    // What another request committed meanwhile stays in the change log.
    api.changes?.rewind(api.store.revision === committedRevision ? revision : api.changes.current());
    await api.change(() => api.store.transact(() => writeJob(api, { jobId, archive, log: [], error, progress: 0 })));
    throw error instanceof DataError ? error : invalid(`The solution import failed: ${error.message}`);
  }
  // The imported keys start Pending; each gets its index job once the import has committed.
  for (const member of created)
    await activateKey(api, member.logical, lower(member.name), caller?.systemuserid ?? null);
}

// ---- The module

// Resolves with the asyncoperation row once the job is Completed (statecode 3) with any status, for tests and tools that wait
// on an ImportSolutionAsync run. There is no deadline: the completion signal comes from the job's own writes.
export function solutionImportJob(api, asyncId) {
  return whenJobSettled(api.store, asyncId);
}

// An import updates an installed solution of the same unique name only when both are managed or both are
// unmanaged. The Default solution is exempt. The 0x80048041 code and message are documented; the 400 status is a guess.
function assertModesMatch(store, archive) {
  const name = archive.solution.uniqueName;
  if (lower(name) === lower(DEFAULT_SOLUTION)) return;
  const installed = rowsOf(store, 'solution').find(
    (s) => lower(s.uniquename) === lower(name) && s.parentsolutionid == null,
  );
  if (installed && (installed.ismanaged === true) !== archive.solution.managed)
    throw new DataError(
      'Import can only update solutions when the modes match. Uninstall the current solution and try again.',
      400,
      'InvalidRequest',
      { innerCode: '0x80048041' },
    );
}
// The archive an import writes. A HoldingSolution import stages the upgrade (holdingArchive) after its checks pass
// (assertStageable). Any other import first checks its mode against the installed solution (assertModesMatch).
function stagedArchive(api, archive, body) {
  if (body.HoldingSolution !== true) {
    assertModesMatch(api.store, archive);
    return archive;
  }
  assertStageable(api.store, archive);
  return holdingArchive(archive);
}

// Writes a row that a Solution source defines. A value the source changes replaces the one listed before; a value that was
// changed since (an update through the API) is kept. state.dataverse.sourceSolutions remembers what was listed: a row that a
// data pack brings has no record of it, so only the columns it lacks are written.
function listSourceRow(store, table, idColumn, id, values) {
  const listed = store.state.dataverse.sourceSolutions;
  const rows = rowsOf(store, table);
  const key = `${table}/${id}`;
  const row = rows.find((item) => lower(item[idColumn]) === id);
  if (!row) rows.push({ [idColumn]: id, ...values });
  else for (const [name, value] of Object.entries(values)) if (row[name] === listed[key]?.[name]) row[name] = value;
  listed[key] = { ...values };
}

// A root table the source no longer names leaves the solution.
function dropSourceTables(store, org, solutionid, uniquename, tables) {
  const listed = store.state.dataverse.sourceSolutions;
  const key = `tables/${solutionid}`;
  for (const logical of listed[key] ?? []) {
    if (tables.includes(logical)) continue;
    const objectid = componentObjectId({ kind: 'entity', logical, name: null }, org, store.state.mappings);
    const rows = rowsOf(store, 'solutioncomponent');
    const at = rows.findIndex((row) => lower(row.solutionid) === solutionid && lower(row.objectid) === objectid);
    if (at >= 0) rows.splice(at, 1);
    const bag = store.state.dataverse.solutionComponents ?? {};
    const name = lower(uniquename);
    if (bag[name]) bag[name] = bag[name].filter((item) => item.kind !== 'entity' || lower(item.logical) !== logical);
  }
  listed[key] = tables;
}

function tableMember(store, org, solutionid, logical) {
  const objectid = componentObjectId({ kind: 'entity', logical, name: null }, org, store.state.mappings);
  return rowsOf(store, 'solutioncomponent').find(
    (item) => lower(item.solutionid) === solutionid && lower(item.objectid) === objectid,
  );
}

// The members have the behavior that the source states, unless a request changed it since.
function followBehaviors(store, org, solutionid, behaviors) {
  const listed = store.state.dataverse.sourceSolutions;
  const key = `behaviors/${solutionid}`;
  for (const [logical, behavior] of behaviors) {
    if (listed[key]?.[logical] === behavior) continue;
    const row = tableMember(store, org, solutionid, logical);
    if (row) row.rootcomponentbehavior = behavior;
  }
  listed[key] = Object.fromEntries(behaviors);
}

// Each Solution source with a manifest is listed as its solution row, with its publisher and its root tables as
// solutioncomponent rows, as an import of the same archive records them. The rows follow the source at each start; a solution
// or publisher that an import or the API created is kept as it is. Solution and publisher ids derive from the organization and
// the unique names, so a restart lists the same solutions; a component row gets a new solutioncomponentid each time it is
// written (each dry-run start).
// ponytail: only root tables (component type 1), roles and column security profiles (solution-security-members.mjs) become
// component rows; other root component types are not listed yet.
const sourceSolutionId = (org, name) => lower(uuidV5(org, `solution:${lower(name)}`));
const rowNamed = (store, table, name) => rowsOf(store, table).find((row) => lower(row.uniquename) === lower(name));

// The id of the publisher a Solution source states, whose row is listed unless another publisher has the name.
function listSourcePublisher(store, org, layer) {
  if (!layer.publisherUniqueName) return null;
  const id = lower(uuidV5(org, `publisher:${lower(layer.publisherUniqueName)}`));
  const publisherid = rowNamed(store, 'publisher', layer.publisherUniqueName)?.publisherid ?? id;
  if (lower(publisherid) === id)
    listSourceRow(store, 'publisher', 'publisherid', id, {
      uniquename: layer.publisherUniqueName,
      friendlyname: pickLabel(layer.publisherNames, DEFAULT_LCID) ?? layer.publisherUniqueName,
      customizationprefix: layer.publisherPrefix ?? null,
      customizationoptionvalueprefix: layer.publisherOptionValuePrefix ?? null,
    });
  return publisherid;
}
function seedSourceSolutions(api) {
  const source = typeof api.schema === 'function' ? api.schema() : api.schema;
  const layers = (source?.layers ?? []).filter((layer) => layer.manifest);
  if (!layers.length) return;
  const { store } = api;
  // api.settings.organizationId is set after the extensions install; the seeded organization row carries it already.
  const org = api.settings.organizationId ?? organizationRecord(store)?.organizationid;
  if (!org) return;
  const componentApi = { ...api, settings: { ...api.settings, organizationId: org } };
  const imported = new Set((store.state.dataverse?.solutionAssets?.layers ?? []).map((layer) => layer.ownerSolutionId));
  // A Solution in several sources is listed as the first one states it, with the root tables of all.
  const listed = new Map(layers.toReversed().map((layer) => [lower(layer.solution), layer]));
  for (const layer of listed.values()) {
    const solutionid = sourceSolutionId(org, layer.solution);
    const existing = rowNamed(store, 'solution', layer.solution);
    store.state.dataverse ??= {};
    const known = (store.state.dataverse.sourceSolutions ??= {});
    // A solution deleted since it was last seen stays deleted.
    if (!existing && known[`solution/${solutionid}`]) continue;
    if (existing && (lower(existing.solutionid) !== solutionid || imported.has(existing.solutionid))) {
      known[`solution/${solutionid}`] ??= {};
      continue;
    }
    const publisherid = listSourcePublisher(store, org, layer);
    listSourceRow(store, 'solution', 'solutionid', solutionid, {
      uniquename: layer.solution,
      friendlyname: pickLabel(layer.names, DEFAULT_LCID) ?? layer.solution,
      version: layer.version ?? DEFAULT_VERSION,
      ismanaged: ['1', 'true'].includes(lower(layer.managed)),
      isvisible: true,
      publisherid,
      installedon: null,
    });
    const roots = layers
      .filter((item) => lower(item.solution) === lower(layer.solution))
      .flatMap((item) => item.rootComponents ?? [])
      .filter((component) => component.type === 1 && component.schemaName);
    const behaviors = tableBehaviors(roots);
    const tables = [...behaviors.keys()].filter((logical) => store.state.mappings[logical]);
    // A root table listed before is in the solution, unless it was removed from it since.
    const members = known[`tables/${solutionid}`] ?? (existing ? tables : []);
    const added = tables.filter((logical) => !members.includes(logical));
    if (added.length)
      addSolutionComponents(
        componentApi,
        layer.solution,
        added.map((logical) => ({ kind: 'entity', logical, name: null, behavior: behaviors.get(logical) })),
      );
    followBehaviors(store, org, solutionid, behaviors);
    dropSourceTables(store, org, solutionid, layer.solution, tables);
    listSourceSecurity(componentApi, source, { solutionid, uniquename: layer.solution });
  }
}

// A patch (CloneAsPatch) and the solution row of a data pack carry no isvisible.
function showSolutions(store) {
  for (const row of rowsOf(store, 'solution')) row.isvisible ??= true;
}

export function install(api) {
  seedMappings(api.store);
  markStagedUpgrades(api.store.state);
  seedSourceSolutions(api);
  showSolutions(api.store);
  const { store } = api;
  // A solution row deleted through the record pipeline (a Web API delete or a bulk delete) takes the holding markers that name
  // it. Inside a transaction the drop waits for the commit, so a rolled-back delete keeps its markers.
  api.recordHooks.add('afterWrite', (_c, mapping, { operation, id }) => {
    if (mapping.logicalName !== 'solution' || operation !== 'delete') return;
    const removed = new Set([lower(id)]);
    if (store.inTransaction()) store.onCommit(() => dropHoldingMarkers(store, removed));
    else dropHoldingMarkers(store, removed);
  });
  api.recordHooks.add('beforeWrite', (_c, mapping, { operation, data }) => {
    if (mapping.logicalName !== 'solution' || operation === 'delete') return;
    if (operation === 'create' && !data.version) data.version = DEFAULT_VERSION;
    else if (typeof data.version === 'string' && data.version) checkRowVersion(data.version);
  });
  // A name of no Solution refuses the write of any row, before it is stored (recorded 2026-12-24, two runs).
  api.recordHooks.add('beforeWrite', (c, _mapping, { operation }) => {
    if (c && (operation === 'create' || operation === 'update')) namedSolution(api, solutionHeadersOf(c));
  });
  api.recordHooks.add('afterWrite', (c, mapping, { operation, id }) => {
    if (operation === 'create' || operation === 'update') joinSolution(api, c, mapping.logicalName, id);
  });
  bindOrganizationHook(api, 'rowDeleted', (table, id) => {
    leaveSolutionsAsRow(api, table, id);
    forgetSourceSecurity(store.state, table, id);
    dropUnpublished(store.state, table, id);
  });
  installSolutionDelete(api);
  installSolutionMessages(api, {
    readArchive,
    importArchive: (archive, options) => importArchive(api, archive, options),
    exportArchive: (row, options) => buildSolutionArchive(api, row, options),
  });
  const exportOperation = {
    name: 'ExportSolution',
    kind: 'action',
    binding: 'unbound',
    signature: {
      params: [
        ['SolutionName', 'Edm.String'],
        ['Managed', 'Edm.Boolean'],
      ],
      response: [['ExportSolutionFile', 'Edm.Binary']],
    },
    async handle(ctx) {
      requireMetadataPrivilege(api, ctx, 'prvExportCustomization', 'solution');
      const name = String(ctx.body?.SolutionName ?? '').trim();
      if (!name) throw invalid('SolutionName is required.');
      const row = rowNamed(store, 'solution', name);
      // A missing solution fails the export with the documented 0x80048037 and message; the 404 status is a guess.
      if (!row)
        throw new DataError(
          'An error occurred while exporting a solution. The solution does not exist in this system.',
          404,
          'NotFound',
          { innerCode: '0x80048037' },
        );
      assertUnpatched(store, row);
      const zip = await buildSolutionArchive(api, row, { managed: ctx.body?.Managed === true });
      return {
        status: 200,
        body: {
          '@odata.context': contextUrl(ctx.origin, ctx.version, 'Microsoft.Dynamics.CRM.ExportSolutionResponse'),
          ExportSolutionFile: zip.toString('base64'),
        },
      };
    },
  };
  const importOperation = {
    name: 'ImportSolution',
    kind: 'action',
    binding: 'unbound',
    signature: {
      params: [
        ['OverwriteUnmanagedCustomizations', 'Edm.Boolean'],
        ['PublishWorkflows', 'Edm.Boolean'],
        ['CustomizationFile', 'Edm.Binary'],
        ['ImportJobId', 'Edm.Guid'],
        ['HoldingSolution', 'Edm.Boolean'],
      ],
    },
    async handle(ctx) {
      requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
      const body = ctx.body ?? {};
      const archive = readArchive(body.CustomizationFile, body.ComponentParameters);
      const target = stagedArchive(api, archive, body);
      const jobId = reserveImportJobId(store, body.ImportJobId);
      try {
        await importArchive(api, target, {
          overwrite: body.OverwriteUnmanagedCustomizations === true,
          publishWorkflows: body.PublishWorkflows === true,
          jobId,
          origin: ctx.origin,
          version: ctx.version,
          caller: ctx.caller,
        });
      } finally {
        releaseImportJobId(store, jobId);
      }
      return undefined; // 204 No Content
    },
  };
  const asyncOperation = {
    name: 'ImportSolutionAsync',
    kind: 'action',
    binding: 'unbound',
    signature: {
      params: [
        ['OverwriteUnmanagedCustomizations', 'Edm.Boolean'],
        ['PublishWorkflows', 'Edm.Boolean'],
        ['CustomizationFile', 'Edm.Binary'],
        ['ImportJobId', 'Edm.Guid'],
        ['HoldingSolution', 'Edm.Boolean'],
      ],
      response: [
        ['ImportJobKey', 'Edm.String'],
        ['AsyncOperationId', 'Edm.Guid'],
      ],
    },
    async handle(ctx) {
      requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
      const body = ctx.body ?? {};
      const archive = readArchive(body.CustomizationFile, body.ComponentParameters);
      const target = stagedArchive(api, archive, body);
      const jobId = reserveImportJobId(store, body.ImportJobId);
      const overwrite = body.OverwriteUnmanagedCustomizations === true;
      let asyncId;
      try {
        await api.change(() =>
          api.store.transact(() => writeJob(api, { jobId, archive: target, log: [], progress: 0 }), { isolated: true }),
        );
        // The import runs as an asyncoperation job on the shared queue (dataverse-async systemJob): Ready, then Locked, then
        // Completed with Succeeded (30) or Failed (31). The job's own error, when it fails, is the operation's message.
        asyncId = await api.systemJob(
          {
            name: `Import ${target.solution.uniqueName}`,
            operationtype: IMPORT_SOLUTION_TYPE,
            callerId: ctx.caller.systemuserid,
          },
          () =>
            importArchive(api, target, {
              overwrite,
              publishWorkflows: body.PublishWorkflows === true,
              jobId,
              origin: ctx.origin,
              version: ctx.version,
              caller: ctx.caller,
            }),
        );
      } finally {
        releaseImportJobId(store, jobId);
      }
      return {
        status: 200,
        body: {
          '@odata.context': contextUrl(ctx.origin, ctx.version, 'Microsoft.Dynamics.CRM.ImportSolutionAsyncResponse'),
          AsyncOperationId: asyncId,
          ImportJobKey: jobId,
        },
      };
    },
  };
  // RetrieveFormattedImportJobResults: natively the results are in Microsoft Excel format; here the import log Mirage writes
  // is the data. The importjob row is written by the import, so an unknown id is the one error here.
  const formattedResults = {
    name: 'RetrieveFormattedImportJobResults',
    kind: 'function',
    binding: 'unbound',
    signature: { params: [['ImportJobId', 'Edm.Guid']], response: [['FormattedResults', 'Edm.String']] },
    handle(ctx) {
      requireMetadataPrivilege(api, ctx, 'prvReadImportJob', 'importjob'); // privilege name assumed from the table privilege pattern
      const id = String(ctx.params?.ImportJobId ?? '');
      const row = rowsOf(store, 'importjob').find((r) => sameGuid(r.importjobid, id));
      if (!row)
        throw new DataError(`importjob With Id = ${id} Does Not Exist`, 404, 'NotFound', { innerCode: '0x80040217' });
      return {
        status: 200,
        body: {
          '@odata.context': contextUrl(
            ctx.origin,
            ctx.version,
            'Microsoft.Dynamics.CRM.RetrieveFormattedImportJobResultsResponse',
          ),
          FormattedResults: row.data ?? '',
        },
      };
    },
  };
  for (const op of [exportOperation, importOperation, asyncOperation, formattedResults]) api.registry.register(op);
  // ImportSolutions is internal to the platform, so it answers the not-simulated default.
  // https://learn.microsoft.com/dotnet/api/microsoft.crm.sdk.messages.importsolutionsrequest
  registerInternalMessage(api, {
    name: 'ImportSolutions',
    kind: 'action',
    binding: 'unbound',
    signature: {
      params: [
        ['OverwriteUnmanagedCustomizations', 'Edm.Boolean'],
        ['PublishWorkflows', 'Edm.Boolean'],
        ['CustomizationFiles', 'Edm.Binary'],
        ['ImportJobId', 'Edm.Guid'],
        ['ConvertToManaged', 'Edm.Boolean'],
        ['SkipProductUpdateDependencies', 'Edm.Boolean'],
        ['HoldingSolution', 'Edm.Boolean'],
      ],
    },
  });
}

export function reset(api) {
  api.store.transact(() => {
    seedMappings(api.store);
    markStagedUpgrades(api.store.state);
    seedSourceSolutions(api);
  });
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
export function describe() {
  return {
    name: 'dataverse-solutions',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    reason: 'Solution export, import, components, dependencies, patches, upgrades and layers run against the store.',
    operations: [
      {
        name: 'RetrieveFormattedImportJobResults',
        level: 'contract',
        reason: 'Returns the import log Mirage writes, not the native Excel format.',
      },
      {
        name: 'RetrieveDependenciesForDelete',
        level: 'contract',
        reason: 'No test in mirage/test exercises it.',
      },
      {
        name: 'RetrieveMissingDependenciesWithMetadata',
        level: 'contract',
        reason: 'No test in mirage/test exercises it.',
      },
      {
        name: 'RemoveActiveCustomizations',
        level: 'contract',
        reason: 'No test in mirage/test exercises it.',
      },
      {
        name: 'BulkRemoveActiveCustomizationsAsync',
        level: 'contract',
        reason: 'No test in mirage/test exercises it.',
      },
    ],
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}
