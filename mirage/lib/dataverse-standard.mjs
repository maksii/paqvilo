// Runtime view of the Microsoft Learn standard table reference (lib/dataverse-standard-tables.json, built by
// scripts/dataverse-standard-tables.mjs). The file holds facts only: names, types, option labels, ownership and
// relationships. The Dataverse layer reads it under Solution metadata, and seed() adds insert-only, dataverseOnly
// stand-in mappings for the standard tables. Partial elastic mappings inherit the table type. dataverse-standard-sitemap.json
// holds the site map table in the same layout, read from its own Learn page.
import fs from 'node:fs';
import { tableFields, tableColumnDefaults } from './solution-fields.mjs';
import { HIERARCHICAL_STANDARD, standardReference } from './solution-standard.mjs';
import { builtInKey, SYSTEM_ATTRIBUTES } from './dataverse-elastic.mjs';
import { untrackedMember } from './state-tracking.mjs';

const LCID = 1033;
const FILE = new URL('./dataverse-standard-tables.json', import.meta.url);
const SITE_MAP_FILE = new URL('./dataverse-standard-sitemap.json', import.meta.url);
const SET_TYPE = { bit: 'boolean', picklist: 'picklist', state: 'state', status: 'status' };
// Standard tables whose definition reports IsCustomizable false; the platform reports true for the others.
const NOT_CUSTOMIZABLE = new Set(
  `activityparty appmodule appmodulecomponent attributemaskingrule backgroundoperation botcomponent
  botcomponentcollection bulkdeletefailure businessprocess calendar calendarrule card columnmapping
  connectionreference customapi customapirequestparameter customapiresponseproperty delegatedauthorization
  dependency desktopflowbinary duplicaterecord environmentvariabledefinition environmentvariablevalue flowgroup
  flowmachine flowmachinegroup flowmachinenetwork flowrun flowsession fxexpression githubappconfig import
  importentitymapping importlog languagelocale lookupmapping mailboxtrackingfolder maskingrule
  mobileofflineprofile mobileofflineprofileitem mobileofflineprofileitemassociation mobileofflineprofileitemfilter
  msdyn_aiconfiguration msdyn_aimodel msdyn_aitemplate msdyn_pminferredtask msdyn_pmrecording ownermapping
  picklistmapping pluginassembly pluginpackage plugintracelog plugintype post postcomment postfollow postregarding
  principalobjectaccess principalobjectattributeaccess privilege recurrencerule recyclebinconfig retaineddataexcel
  sdkmessage sdkmessagefilter sdkmessageprocessingstep sdkmessageprocessingstepimage
  sdkmessageprocessingstepsecureconfig serviceendpoint sharedworkspace solutioncomponent
  sourcecontrolbranchconfiguration sourcecontrolcomponent sourcecontrolcomponentpayload sourcecontrolconfiguration
  systemform theme timezonedefinition timezonelocalizedname timezonerule transformationmapping
  transformationparametermapping virtualentitymetadata webresource workflowlog`.split(/\s+/),
);

// The platform's tables whose definition reports IsOptimisticConcurrencyEnabled false (live list-bg-enhanced c-look entities,
// 2026-12-25, two runs over 1119 tables); every other table of the reference reports true.
const NO_OPTIMISTIC_CONCURRENCY = new Set(
  `appmodulecomponent asyncoperation audit bulkdeletefailure bulkdeleteoperation certificatecredential columnmapping
  duplicaterecord duplicaterule duplicaterulecondition entity import importentitymapping importfile importjob importlog
  importmap languagelocale lookupmapping mailboxtrackingfolder managedidentity mobileofflineprofile
  mobileofflineprofileitem mobileofflineprofileitemassociation ownermapping picklistmapping plugintracelog position post
  postcomment postfollow postregarding processsession queuemembership sdkmessageprocessingstepsecureconfig
  serviceendpoint sharepointdocument socialactivity socialprofile solutioncomponentdefinition teamtemplate theme
  transformationmapping transformationparametermapping workflowlog`.split(/\s+/),
);
// Tables with the flag that are not in the reference file.
const OPTIMISTIC_CONCURRENCY = new Set(
  `sdkmessagepair sdkmessagerequest sdkmessagerequestfield sdkmessageresponse sdkmessageresponsefield systemuserprofiles
  systemuserroles teammembership teamprofiles teamroles`.split(/\s+/),
);

let file = null;
let schema = null;
let fieldCache = null;
const ACTIVITY_BASE = 'activitypointer';
// Standard columns that are not OData properties of their table, even on input: the platform's internal duplicate check of an
// email, and a task's regarding type (live cov9-writes/1797673579065 writes.r9-task-create-regarding-contact.read: "Could not
// find a property named 'regardingobjecttypecode' on type 'Microsoft.Dynamics.CRM.task'").
const NOT_ODATA = new Map([
  ['email', ['messageiddupcheck']],
  ['task', ['regardingobjecttypecode']],
]);
let globalSets = null;

const deepFreeze = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

// Standard tables with a Web API entity set whose read message has no processor: the platform answers MessageProcessor.Empty
// (live cov8-writes/1797664601445 writes.r8-chunked-upload-multi-chunk-206.attachment: Retrieve of a fileattachment).
const NO_READ_PROCESSOR = new Map([
  ['calendarrule', new Set(['Retrieve', 'RetrieveMultiple'])],
  ['postregarding', new Set(['Retrieve', 'RetrieveMultiple'])],
  ['fileattachment', new Set(['Retrieve'])],
]);
/** Whether a standard table has no processor for a read message (Retrieve or RetrieveMultiple). */
export const lacksReadProcessor = (logical, message) => NO_READ_PROCESSOR.get(logical)?.has(message) === true;

// Standard tables whose DELETE of a row that is no longer there answers 204 (live cov9-writes/1797673579065 cleanup.attachment0
// to .attachment8, after the email delete took the attachments and their reads answered 404). A note is one too: live
// cov12-writes/1797712228306 cleanup.note4 answers 204 for the note cleanup.freshNote had deleted (its .gone read 404), and
// cov10-writes/1797692952815 cleanup.note0 for a note that never existed; no recorded note DELETE answers 404.
const ABSENT_DELETE_SUCCEEDS = new Set(['activitymimeattachment', 'annotation']);
/** Whether a DELETE of a row of this standard table that is not there succeeds. */
export const deletesAbsentRow = (logical) => ABSENT_DELETE_SUCCEEDS.has(logical);
// The scheduled window of a calendar activity (an appointment) is application-required: its service refuses a create without
// it and records the actual minutes on close (see platform-settings stampActivityCreate and stampActivityClose).
const WINDOW = ['scheduledstart', 'scheduledend'];
const REQUIRED_LEVELS = new Set(['applicationrequired', 'systemrequired']);
/** Whether a standard activity table requires its scheduled window (start and end). */
export const requiresWindow = (logical) =>
  WINDOW.every((name) => REQUIRED_LEVELS.has(standardTableDef(logical)?.attributes?.[name]?.requiredLevel));
/**
 * The table a DELETE of a row that is not there names: an activity's delete is the activity service's, which names
 * ActivityPointer (live cov9-writes/1797673579065 cleanup.email0 and cleanup.task0); a calendar activity's is its own
 * service's, which names the table (live cov13-writes/1797727726543 cleanup.appointments2: Entity 'appointment'); any
 * other table names itself.
 */
export const deleteNotFoundName = (logical) =>
  logical !== ACTIVITY_BASE && standardTableDef(logical)?.isActivity === true && !requiresWindow(logical)
    ? 'ActivityPointer'
    : logical;

// The participation type each party-list column of an activity reads its parties from (the activityparty
// participationtypemask options: 1 Sender, 2 To, 3 CC, 4 BCC, 5 Required attendee, 6 Optional attendee, 7 Organizer,
// 10 Resource, 11 Customer, 13 Related).
const PARTY_LIST_MASKS = new Map([
  ['from', 1],
  ['to', 2],
  ['cc', 3],
  ['bcc', 4],
  ['requiredattendees', 5],
  ['optionalattendees', 6],
  ['organizer', 7],
  ['resources', 10],
  ['customers', 11],
  ['related', 13],
]);
/**
 * The participation types an activity's party-list columns hold, or null when one of them has no known type. An activity
 * keeps a party of one of these types only (live cov13-writes/1797727726543: an appointment drops a To party,
 * writes.r13-appointment-create-derived-columns.to-party.parties and .patch.to-party.parties; a phone call drops a Required
 * attendee, writes.r13-phonecall-create-parties-and-defaults.attendee-party.parties).
 */
export function partyListMasks(columns) {
  const masks = columns.map((name) => PARTY_LIST_MASKS.get(name));
  return masks.includes(undefined) ? null : new Set(masks);
}
/** The party-list columns of a standard table. */
export const standardPartyLists = (logical) =>
  Object.entries(standardTableDef(logical)?.attributes ?? {})
    .filter(([, attribute]) => attribute?.type === 'partylist')
    .map(([name]) => name);

// Columns a $select of a standard table's column brings along: a note read that names _objectid_value also answers
// objecttypecode (live cov12-writes/1797712228306, every note read of writes.r12-note-blocks-update-existing and
// writes.r12-note-attachment-removed-by-patch). An activity's _regardingobjectid_value brings no regardingobjecttypecode
// (live cov10-writes/1797692952815 task reads), so this is a fact of the note table, not of a lookup's type column.
// Selecting either appointment endpoint includes the all-day flag (cov14-window-select/1797787490008
// appointments.scheduledstart, appointments.scheduledend and appointments.both). An email's description brings its safe copy
// and whether it is unsafe (recorded 2026-12-22, two runs).
const SELECTED_WITH = new Map([
  ['annotation', new Map([['_objectid_value', ['objecttypecode']]])],
  ['appointment', new Map(WINDOW.map((name) => [name, ['isalldayevent']]))],
  ['email', new Map([['description', ['isunsafe', 'safedescription']]])],
]);
/** The columns a $select of this standard table's column also answers. */
export const selectedWith = (logical, name) => SELECTED_WITH.get(logical)?.get(name) ?? [];

// Lookups the platform answers without the referenced row's name: a note's or an attachment's regarding object (live
// cov2-cross cross.std-annotation-row, cov2-odata-query r2.standard.annotationsByRegarding, cov9-writes/1797673579065
// writes.r9-attachment-create-with-body.read: _objectid_value with its navigation and table, no FormattedValue).
const UNNAMED_LOOKUPS = new Map([
  ['annotation', ['objectid']],
  ['activitymimeattachment', ['objectid']],
]);
// The platform's Owner party (participation 9) of an activity names its user by table alone (live
// cov10-writes/1797692952815 writes.r10-email-party-resolved-record.parties and .patch.parties: the Owner party's
// _partyid_value has no FormattedValue, the Sender party of the same user has one).
const UNNAMED_PARTIES = new Set([9]);
const participation = (row) => Number(row?.participationtypemask?.value ?? row?.participationtypemask);
/** Whether a read answers this lookup of a standard table (of this stored row) without a FormattedValue. */
export const unnamedLookup = (logical, attribute, row) =>
  UNNAMED_LOOKUPS.get(logical)?.includes(attribute) === true ||
  (logical === 'activityparty' && attribute === 'partyid' && UNNAMED_PARTIES.has(participation(row)));
// Lookups the platform answers without their navigation when they reference a row of these tables: a party that is a
// user (live cov10-writes/1797692952815 writes.r10-email-party-resolved-record.parties: the Sender and Owner parties of
// the calling user carry only the lookup's table; the account and contact parties name partyid_account, partyid_contact).
// The mapped user of a site visitor has no navigation either (live list-bj-usermapping, 2026-12-26, two runs).
const UNNAVIGATED_TARGETS = new Map([
  ['activityparty', new Map([['partyid', new Set(['systemuser'])]])],
  ['powerpagesusermapping', new Map([['systemuser', new Set(['systemuser'])]])],
]);
/** Whether a read answers this lookup of a standard table, referencing a row of `target`, without its navigation. */
export const unnavigatedLookup = (logical, attribute, target) =>
  UNNAVIGATED_TARGETS.get(logical)?.get(attribute)?.has(target) === true;

/**
 * The navigation of a table's owner lookup: a standard activity table's is ownerid_<table> (its owner_<table>s relationship;
 * live cov10-writes/1797692952815 writes.r10-task-closed-readback.read: "ownerid_task"), any other table's ownerid.
 */
export const ownerNavigation = (logical) =>
  logical !== ACTIVITY_BASE && standardTableDef(logical)?.isActivity === true ? `ownerid_${logical}` : 'ownerid';

/** The default IsCustomizable value of a table. */
export const isCustomizableTable = (logical) => !NOT_CUSTOMIZABLE.has(logical);
/** IsOptimisticConcurrencyEnabled of a platform table; null for one that was not recorded (a Dynamics 365 app's, for one). */
export function optimisticConcurrencyOf(logical) {
  if (NO_OPTIMISTIC_CONCURRENCY.has(logical)) return false;
  return standardTableDef(logical) || OPTIMISTIC_CONCURRENCY.has(logical) ? true : null;
}
/** The standard tables with notes: the targets of a note's regarding column. A table has notes exactly when it is one. */
export const standardNoteTables = () => standardSchema().targets['annotation/objectid'] ?? [];

/** The parsed standard file (commit, licence, source, tables, relationships, optionSets), read once and frozen. */
function loadStandard() {
  if (file) return file;
  const [standard, siteMap] = [FILE, SITE_MAP_FILE].map((url) => JSON.parse(fs.readFileSync(url, 'utf8')));
  Object.assign(standard.tables, siteMap.tables);
  Object.assign(standard.relationships, siteMap.relationships);
  file = deepFreeze(standard);
  return file;
}

/**
 * The file as a solution schema, so tableFields and fieldDefinition work unchanged. Lookup targets come from the
 * one-to-many relationships (as buildSolutionSchema derives them). isActivity is derived: an activity table's
 * primary id column is activityid (the nine activitypointer-derived tables).
 */
export function standardSchema() {
  if (schema) return schema;
  const data = loadStandard();
  const tables = {};
  for (const [name, table] of Object.entries(data.tables))
    tables[name] = { ...table, isActivity: table.primaryIdAttribute === 'activityid' };
  const targets = {};
  for (const rel of Object.values(data.relationships))
    if (rel.type === 'one-to-many') {
      const targetKey = `${rel.referencingEntity}/${rel.referencingAttribute}`;
      targets[targetKey] ??= new Set();
      targets[targetKey].add(rel.referencedEntity);
    }
  schema = Object.freeze({
    lcid: LCID,
    tables,
    relationships: data.relationships,
    optionSets: data.optionSets,
    targets: Object.fromEntries(
      Object.entries(targets).map(([key, set]) => [
        key,
        [...set].sort(/* NOSONAR: preserve default string coercion */),
      ]),
    ),
  });
  return schema;
}

let relationshipIndex = null;
/** A relationship of the platform's own tables by schema name, in any letter case; undefined when the reference has none. */
export function standardRelationship(schemaName) {
  relationshipIndex ??= new Map(
    Object.values(standardSchema().relationships).map((rel) => [
      rel.schemaName.toLowerCase(),
      { ...rel, source: standardReference(rel.referencingEntity ?? rel.entity1) },
    ]),
  );
  return relationshipIndex.get(String(schemaName ?? '').toLowerCase());
}

/** One standard table (logical name), with isActivity; null when the file does not list it. */
export function standardTableDef(logical) {
  return standardSchema().tables[String(logical ?? '').toLowerCase()] ?? null;
}

// The catalog can preserve schema casing where the service names a lowercase logical collection.
// Honor that spelling only for seeded sets whose names otherwise agree exactly.
const usesLogicalCollection = (table) => table.entitySet.toLowerCase() === table.logicalCollectionName;
export function standardEntitySet(mapping) {
  if (!mapping?.standardTable) return mapping?.entitySet;
  const table = standardTableDef(mapping.logicalName);
  return table && mapping.entitySet === table.entitySet && usesLogicalCollection(table)
    ? table.logicalCollectionName
    : mapping.entitySet;
}

// Exact configured names always take priority over a standard collection's additional route.
let collectionAliases;
export function standardCollectionOwner(mappings, set) {
  collectionAliases ??= new Map(
    Object.values(standardSchema().tables)
      .filter((table) => table.entitySet !== table.logicalCollectionName && usesLogicalCollection(table))
      .map((table) => [table.logicalCollectionName, table.logicalName]),
  );
  const name = collectionAliases.get(set);
  return name && mappings[name]?.standardTable && standardEntitySet(mappings[name]) === set ? name : undefined;
}

/** Field definitions of a standard table, as tableFields builds them for Solution tables. Cached per table; treat as read-only. */
export function standardFields(logical) {
  fieldCache ??= new Map();
  const name = String(logical ?? '').toLowerCase();
  if (!fieldCache.has(name)) {
    const fields = tableFields(standardSchema(), name);
    for (const column of NOT_ODATA.get(name) ?? []) {
      const field = fields[column];
      if (field)
        fields[column] = { ...field, columnMetadata: { ...field.columnMetadata, isValidODataAttribute: false } };
    }
    fieldCache.set(name, Object.freeze(fields));
  }
  return fieldCache.get(name);
}

/** Standard fields under own (Solution) fields: own keys win, standard fills the rest. */
export function mergeFields(base, own) {
  return { ...base, ...own };
}

let entityIndex = null;

function indexStandardRelationship(rel, count, add) {
  if (rel.type === 'one-to-many') {
    const shared = count.get(`${rel.referencingEntity}|${rel.referencingNavigation}`) > 1;
    const normal = shared
      ? { ...rel, referencingNavigation: `${rel.referencingNavigation}_${rel.referencedEntity}` }
      : rel;
    add(rel.referencingEntity, normal);
    if (rel.referencedEntity !== rel.referencingEntity) add(rel.referencedEntity, normal);
  } else {
    for (const entity of new Set(rel.entities)) add(entity, rel);
  }
}

/**
 * Relationships per standard table. A lookup shared by several targets (email.acceptingentityid -> queue and systemuser)
 * would give both navigations one name, so each such navigation is keyed by its target: acceptingentityid_queue.
 */
function relationshipsByEntity() {
  if (entityIndex) return entityIndex;
  const rels = Object.values(loadStandard().relationships);
  const count = new Map();
  for (const rel of rels) {
    if (rel.type !== 'one-to-many') continue;
    const key = `${rel.referencingEntity}|${rel.referencingNavigation}`;
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  entityIndex = new Map();
  const add = (entity, rel) => {
    if (!entityIndex.has(entity)) entityIndex.set(entity, []);
    entityIndex.get(entity).push(rel);
  };
  for (const rel of rels) indexStandardRelationship(rel, count, add);
  return entityIndex;
}

/**
 * Navigations a standard table gets from the file, in mapping shape (solution-data importSolutionData). Only
 * relationships whose other table satisfies exists(name) are returned. Keyed by navigation name.
 */
export function standardRelationshipsFor(logical, exists = () => true) {
  const name = String(logical ?? '').toLowerCase();
  const tables = standardSchema().tables;
  const pk = (table) => tables[table]?.primaryIdAttribute;
  const out = {};
  for (const rel of relationshipsByEntity().get(name) ?? []) {
    const cascade = rel.cascade ? { cascade: { ...rel.cascade } } : {};
    if (rel.type === 'one-to-many') addOneToManyRelationships(out, rel, name, exists, cascade);
    else addManyToManyRelationships(out, rel, name, exists, pk);
  }
  return out;
}

function addOneToManyRelationships(out, rel, name, exists, cascade) {
  if (rel.referencingEntity === name && exists(rel.referencedEntity))
    out[rel.referencingNavigation] = {
      entity: rel.referencedEntity,
      from: rel.referencingAttribute,
      to: rel.referencedAttribute,
      many: false,
      schemaName: rel.schemaName,
      type: 'many-to-one',
      partner: rel.referencedNavigation,
      ...cascade,
      ...(HIERARCHICAL_STANDARD.has(rel.schemaName) ? { hierarchical: true } : {}),
    };
  if (rel.referencedEntity === name && exists(rel.referencingEntity))
    out[rel.referencedNavigation] = {
      entity: rel.referencingEntity,
      from: rel.referencedAttribute,
      to: rel.referencingAttribute,
      many: true,
      schemaName: rel.schemaName,
      type: 'one-to-many',
      partner: rel.referencingNavigation,
      ...cascade,
      ...(HIERARCHICAL_STANDARD.has(rel.schemaName) ? { hierarchical: true } : {}),
    };
}

function addManyToManyRelationships(out, rel, name, exists, pk) {
  // sides are keyed by entity name; a self-referencing relationship uses entity1/entity2 instead.
  const side = (k) => rel.sides[rel.entities[k]] ?? rel.sides[`entity${k + 1}`];
  // Index 1 is written before index 0, so a self-referencing relationship keeps the first side's values.
  for (const i of [1, 0]) {
    const other = rel.entities[1 - i];
    if (rel.entities[i] !== name || !exists(other)) continue;
    out[side(i).navigation] = {
      entity: other,
      from: pk(name),
      to: pk(other),
      many: true,
      intersect: {
        entity: rel.intersectEntity,
        from: side(i).intersectAttribute,
        to: side(1 - i).intersectAttribute,
      },
      schemaName: rel.schemaName,
      type: 'many-to-many',
      partner: side(1 - i).navigation,
    };
  }
}

/** The standard global choices and those of the state. Choices supplied with their definitions keep their order. */
export function mergedGlobalOptionSets(state) {
  const held = state.dataverse?.globalOptionSets ?? {};
  const supplied = Object.values(held).some((set) => set?.definition);
  return { ...(supplied ? held : {}), ...standardGlobalOptionSets(), ...held };
}

/** Global option sets of the standard file, keyed by Name, in the shape state.dataverse.globalOptionSets uses. Read-only. */
export function standardGlobalOptionSets() {
  if (!globalSets) {
    globalSets = {};
    for (const set of Object.values(loadStandard().optionSets).filter((entry) => entry.isGlobal))
      globalSets[set.name] = {
        name: set.name,
        type: SET_TYPE[set.type] ?? 'picklist',
        // State and status sets carry their values under states/statuses (the same value and labels shape).
        options: (set.options ?? set.states ?? set.statuses).map((option) => ({
          value: option.value,
          label: option.labels?.[LCID] ?? String(option.value),
          ...(option.labels ? { labels: option.labels } : {}),
        })),
      };
    Object.freeze(globalSets);
  }
  return globalSets;
}

// Create defaults of a standard table: column AppDefaultValue (Yes/No and choice), and the active state with its status.
function standardDefaults(table) {
  const attributes = table.attributes;
  const recordDefaults = tableColumnDefaults(attributes);
  const states = attributes.statecode?.type === 'state' ? (attributes.statecode.optionSet?.states ?? []) : [];
  const valid = states.filter((s) => Number.isInteger(s.value) && Number.isInteger(s.defaultStatus));
  let stateStatusDefaults;
  if (valid.length) {
    stateStatusDefaults = Object.fromEntries(valid.map((s) => [s.value, s.defaultStatus]));
    const active = valid.find((s) => s.value === 0);
    if (active) Object.assign(recordDefaults, { statecode: 0, statuscode: active.defaultStatus });
  }
  // An activity names its own table and is a regular one (live cov9-writes/1797673579065 writes.r9-task-create-regarding-contact
  // and writes.r9-email-draft-with-activity-parties: activitytypecode task and email, isregularactivity true).
  if (table.primaryIdAttribute === 'activityid' && table.logicalName !== ACTIVITY_BASE)
    Object.assign(recordDefaults, { activitytypecode: table.logicalName, isregularactivity: true });
  return { recordDefaults, stateStatusDefaults };
}

/** The managed property behind a column, which carries the column's own name except here. */
export const managedPropertyName = (column) =>
  ({
    iscustomizable: 'iscustomizableanddeletable',
    iscustomprocessingstepallowedforotherpublishers: 'canbedeleted',
  })[column] ?? column;

/**
 * What a new solution component gets in the columns its create omits: published, not hidden, customizable and deletable
 * (Web API reads of the unmanaged rows of 20 live tables, 2026-12-05). A new app is unpublished until it is published
 * (recorded 2026-12-24, two runs). Empty for a table without these columns.
 */
export function componentDefaults(logical, input = {}) {
  const defaults = {};
  for (const { name, type } of Object.values(standardTableDef(logical)?.attributes ?? {}))
    if (input[name] == null && (type === 'managedproperty' || name === 'componentstate'))
      defaults[name] = type === 'managedproperty' ? name !== 'ishidden' : Number(logical === 'appmodule');
  return defaults;
}

// A thin stand-in mapping, as solution-data mappingFor builds it: names, the id and name columns, the column
// types only (dataverseType), and the create defaults.
function mappingOf(table) {
  const mapping = {
    logicalName: table.logicalName,
    entitySet: table.entitySet,
    idColumn: table.primaryIdAttribute,
    ...(table.primaryNameAttribute ? { nameColumn: table.primaryNameAttribute } : {}),
    userConfigured: true,
    dataverseOnly: true,
    standardTable: true,
    tableType: table.tableType ?? 'Standard',
    ...(table.tableType === 'Elastic' ? { alternateKeys: [builtInKey(table.primaryIdAttribute)] } : {}),
    fields: Object.fromEntries(
      Object.entries(table.attributes).map(([column, a]) => [column, { dataverseType: a.type }]),
    ),
    relationships: {},
  };
  const { recordDefaults, stateStatusDefaults } = standardDefaults(table);
  if (stateStatusDefaults) mapping.stateStatusDefaults = stateStatusDefaults;
  if (Object.keys(recordDefaults).length) mapping.recordDefaults = recordDefaults;
  return mapping;
}

// Create defaults for a table the Solution defines (a standard table without a seeded stand-in): a standard column's
// default fills a column that neither the body nor the mapping's recordDefaults set. Seeded stand-ins carry the same
// defaults already, so this changes nothing for them.
function standardCreateDefaults(c, mapping, info) {
  if (info.operation !== 'create') return;
  const table = standardTableDef(mapping.logicalName);
  if (!table) return;
  const { recordDefaults } = standardDefaults(table);
  for (const [column, value] of Object.entries(recordDefaults)) {
    if (column in info.data || column in (mapping.recordDefaults ?? {})) continue;
    info.data[column] = value;
  }
}

// Field definitions for the record layer: a standard table's columns from the file, with the Solution's own fields
// (own) winning. A seeded stand-in has only thin mapping fields, so only its own definitions richer than { dataverseType }
// count. Cached per own-fields object, table and seeded flag; the result is read-only.
const combinedFields = new WeakMap();
export function fieldsWithStandard(store, logical, own) {
  const name = String(logical ?? '').toLowerCase();
  if (!standardTableDef(name)) return own;
  if (!own) return standardFields(name);
  const seeded = store.state.mappings?.[name]?.standardTable === true;
  const key = `${name}|${seeded}`;
  let byKey = combinedFields.get(own);
  if (!byKey) {
    byKey = new Map();
    combinedFields.set(own, byKey);
  }
  if (!byKey.has(key)) {
    const extra = seeded
      ? Object.fromEntries(
          Object.entries(own).filter(([, def]) => Object.keys(def ?? {}).some((k) => k !== 'dataverseType')),
        )
      : own;
    byKey.set(key, mergeFields(standardFields(name), extra));
  }
  return byKey.get(key);
}

/** A standard table's column definition as the catalogue states it under the store's own fields (fieldsWithStandard):
 * option labels and validForRead that a seeded stand-in's thin column types lack. Undefined for other tables. */
export function standardFieldDefinition(store, logical, key) {
  const name = String(logical ?? '').toLowerCase();
  if (!store?.state || !standardTableDef(name)) return undefined;
  return fieldsWithStandard(store, name, store.state.mappings?.[name]?.fields)?.[key];
}

/** The customer address columns a Create of a standard table stamps (native mergeAccount: an account row holds the
 * address1_addressid and address2_addressid of the customeraddress rows the platform creates with it): one per address
 * number 1 and 2 when the catalogue's customeraddress.parentid names the table and the table has the column. */
export function customerAddressColumns(logical) {
  const name = String(logical ?? '').toLowerCase();
  if (!standardTableDef(name) || !standardFields('customeraddress').parentid?.targets?.includes(name)) return [];
  const fields = standardFields(name);
  return [1, 2].filter((n) => fields[`address${n}_addressid`]).map((n) => ({ column: `address${n}_addressid`, n }));
}

/** The navigation a standard table has under segment, when its other table exists in the store (read time; nothing is stored). */
export function standardNavigation(store, logical, segment, relationships, projections) {
  if (relationships && Object.hasOwn(relationships, segment)) return relationships[segment];
  let navigations = projections?.get(logical);
  if (!navigations) {
    navigations = webApiRelationships(
      logical,
      relationshipsOf(store, logical, relationships),
      store.state.mappings?.[logical],
    );
    projections?.set(logical, navigations);
  }
  return Object.hasOwn(navigations, segment) ? navigations[segment] : null;
}

/**
 * The single-valued navigation of activitypointer an activity table has by inheritance (its entity type derives from
 * activitypointer): live cov9-writes/1797673579065 writes.r9-task-create-regarding-contact.item-form binds
 * regardingobjectid_<table> (the table's <Schema>_ActivityPointers relationship) on a task and answers 201. null otherwise.
 */
export function inheritedNavigation(store, logical, segment, projections) {
  if (logical === ACTIVITY_BASE || standardTableDef(logical)?.isActivity !== true) return null;
  const base = store.state.mappings?.[ACTIVITY_BASE];
  const rel = base ? standardNavigation(store, ACTIVITY_BASE, segment, base.relationships, projections) : null;
  return rel?.many === false && !rel.intersect ? rel : null;
}

// Solution and standard relationship definitions may give both self-N:N roles the same navigation.
// Dataverse exposes the second role through a distinct URI, retaining the original relationship schema.
const REFERENCED_SUFFIX = '_referenced';
const referencedNavigation = (name) => name + REFERENCED_SUFFIX;

// A distinct partner wins. With no partner, CSDL falls back to the relationship schema name.
export function selfInverseName(name, partner, schemaName) {
  if (!schemaName) return null;
  const inverse = partner === name ? referencedNavigation(name) : (partner ?? schemaName);
  if (typeof inverse !== 'string' || !/^[A-Za-z_]\w*$/.test(inverse) || inverse === name) return null;
  return Object.hasOwn(Object.prototype, inverse) || inverse === 'prototype' ? null : inverse;
}

// Match both columns before inferring a missing role. Its name can differ from the schema
// and the other role's partner, regardless of which entry was inserted first.
export function mappedInverseName(logical, name, rel, relationships) {
  if (!rel?.intersect || rel.entity !== logical) return null;
  const reverse = Object.entries(relationships).find(
    ([key, other]) =>
      key !== name &&
      other?.intersect &&
      other.entity === logical &&
      other.schemaName === rel.schemaName &&
      other.intersect.entity === rel.intersect.entity &&
      other.intersect.from === rel.intersect.to &&
      other.intersect.to === rel.intersect.from,
  );
  return reverse?.[0] ?? selfInverseName(name, rel.partner, rel.schemaName);
}

// System metadata omitted by Solution exports, shared by the column and navigation projections.
export const SYSTEM_COLUMNS = {
  createdon: { dataverseType: 'datetime', label: 'Created On', schemaName: 'CreatedOn' },
  modifiedon: { dataverseType: 'datetime', label: 'Modified On', schemaName: 'ModifiedOn' },
  createdby: { dataverseType: 'lookup', targets: ['systemuser'], label: 'Created By', schemaName: 'CreatedBy' },
  modifiedby: { dataverseType: 'lookup', targets: ['systemuser'], label: 'Modified By', schemaName: 'ModifiedBy' },
  statecode: {
    dataverseType: 'state',
    label: 'Status',
    schemaName: 'StateCode',
    options: [
      { value: 0, label: 'Active' },
      { value: 1, label: 'Inactive' },
    ],
  },
  statuscode: {
    dataverseType: 'status',
    label: 'Status Reason',
    schemaName: 'StatusCode',
    statuses: [
      { value: 1, label: 'Active', state: 0 },
      { value: 2, label: 'Inactive', state: 1 },
    ],
  },
  versionnumber: { dataverseType: 'bigint', label: 'Version Number', schemaName: 'VersionNumber' },
};
export const OWNER_COLUMNS = {
  ownerid: { dataverseType: 'owner', targets: ['systemuser', 'team'], label: 'Owner', schemaName: 'OwnerId' },
  owninguser: { dataverseType: 'lookup', targets: ['systemuser'], label: 'Owning User', schemaName: 'OwningUser' },
  owningteam: { dataverseType: 'lookup', targets: ['team'], label: 'Owning Team', schemaName: 'OwningTeam' },
  owningbusinessunit: {
    dataverseType: 'lookup',
    targets: ['businessunit'],
    label: 'Owning Business Unit',
    schemaName: 'OwningBusinessUnit',
  },
};

export function ownershipKind(value) {
  if (value === undefined || value === null) return undefined;
  if (value === 1 || /^user/i.test(String(value))) return 'user';
  if (value === 8 || /^organi[sz]ation/i.test(String(value))) return 'org';
  return undefined;
}

export const readOnlyColumn = (dataverseType, extra = {}) => ({
  dataverseType,
  validForCreate: false,
  validForUpdate: false,
  validForRead: true,
  ...extra,
});

export const customColumns = () => ({
  createdonbehalfby: readOnlyColumn('lookup', { targets: ['systemuser'], schemaName: 'CreatedOnBehalfBy' }),
  modifiedonbehalfby: readOnlyColumn('lookup', { targets: ['systemuser'], schemaName: 'ModifiedOnBehalfBy' }),
  importsequencenumber: {
    dataverseType: 'int',
    validForCreate: true,
    validForUpdate: false,
    schemaName: 'ImportSequenceNumber',
  },
  overriddencreatedon: {
    dataverseType: 'datetime',
    validForCreate: true,
    validForUpdate: false,
    schemaName: 'OverriddenCreatedOn',
  },
  timezoneruleversionnumber: {
    dataverseType: 'int',
    validForCreate: true,
    validForUpdate: true,
    schemaName: 'TimeZoneRuleVersionNumber',
  },
  utcconversiontimezonecode: {
    dataverseType: 'int',
    validForCreate: true,
    validForUpdate: true,
    schemaName: 'UTCConversionTimeZoneCode',
  },
});
const CUSTOM_COLUMN_NAMES = new Set(Object.keys(customColumns()));

function defaultColumn(mapping, key) {
  const source = mapping.m ?? mapping;
  if (source.metadataAttributes === 'declared') return false;
  const logical = mapping.logical ?? mapping.logicalName;
  const def = standardTableDef(logical);
  const type = mapping.s?.tableType ?? source.tableType ?? source.dataverseMetadata?.TableType ?? def?.tableType;
  if (mapping.isVirtual ?? type === 'Virtual') return false;
  if (def) return Object.hasOwn(def.attributes, key);
  if (Object.hasOwn(SYSTEM_COLUMNS, key)) return true;
  if (Object.hasOwn(OWNER_COLUMNS, key)) {
    const ownership = ownershipKind(mapping.ownership);
    return ownership === 'user' || (ownership === undefined && Object.hasOwn(mapping.fields ?? {}, 'ownerid'));
  }
  return (
    type !== 'Elastic' &&
    !mapping.s?.isIntersect &&
    !source.intersect &&
    /^[a-z0-9]+_/.test(logical) &&
    CUSTOM_COLUMN_NAMES.has(key)
  );
}

export const attributeKind = (field) => String(field?.columnMetadata?.type ?? field?.dataverseType ?? '').toLowerCase();
export const disabledFile = (field) =>
  field.validForRead === false && field.validForCreate === false && field.validForUpdate === false;

export function supportsImplicitCompanions(mapping) {
  const source = mapping.m ?? mapping;
  const type =
    mapping.s?.tableType ?? source.tableType ?? source.dataverseMetadata?.TableType ?? mapping.def?.tableType;
  return (
    !(mapping.isVirtual ?? type === 'Virtual') && type !== 'Elastic' && !mapping.s?.isIntersect && !source.intersect
  );
}

function mappedField(mapping, name) {
  const field = mapping?.fields?.[name];
  if (!Object.hasOwn(mapping?.fieldMetadata ?? {}, name)) return field;
  const metadata = mapping.fieldMetadata[name];
  return field && typeof field === 'object' ? { ...metadata, ...field } : metadata;
}

export function mappedColumns(mapping) {
  const columns = { ...mapping?.fields, ...mapping?.fieldMetadata };
  for (const name of Object.keys(mapping?.fieldMetadata ?? {})) columns[name] = mappedField(mapping, name);
  return columns;
}

// Only an inferred self-inverse can collide here. Check its candidate source column instead of materializing
// every metadata companion during navigation resolution.
function inverseShadowsCompanion(mapping, name) {
  const suffix = /^(.+)(_base|_timestamp|_url|_name|_date|_state|id)$/.exec(name);
  const currency = name === 'exchangerate' || name === '_transactioncurrencyid_value';
  if (!suffix && !currency) return false;
  const source = mapping.m ?? mapping;
  if (source.metadataAttributes === 'declared') return false;
  const column = suffix?.[1];
  const field = column && mappedField(mapping, column);
  // Rollup companions precede the exclusions for generated file, image and money columns.
  if (suffix?.[2] === '_date' || suffix?.[2] === '_state') {
    const facts = field?.columnMetadata;
    const type = facts?.sourceType ?? field?.sourceType ?? facts?.SourceType ?? field?.SourceType;
    return Number(type?.Value ?? type) === 2;
  }
  if (!supportsImplicitCompanions(mapping)) return false;
  if (currency) return Object.values(mappedColumns(mapping)).some((entry) => attributeKind(entry) === 'money');
  const kind = attributeKind(field);
  if (suffix[2] === '_base') return kind === 'money' && !column.endsWith('_base');
  if (suffix[2] === '_name') return kind === 'file' && !disabledFile(field);
  return kind === 'image';
}

export function inverseShadowsColumn(mapping, name) {
  const field = /^_(.+)_value$/.exec(name)?.[1];
  const declared = (key) =>
    key === mapping.idColumn ||
    Object.hasOwn(mapping.fields ?? {}, key) ||
    Object.hasOwn(mapping.fieldMetadata ?? {}, key) ||
    defaultColumn(mapping, key);
  return declared(name) || (field !== undefined && declared(field)) || inverseShadowsCompanion(mapping, name);
}

export function webApiRelationships(logical, relationships, mapping = {}) {
  let projected = relationships;
  const entries = Object.entries(relationships);
  for (const [name, rel] of entries) {
    const inverse = mappedInverseName(logical, name, rel, relationships);
    if (!inverse || Object.hasOwn(relationships, inverse) || inverseShadowsColumn(mapping, inverse)) continue;
    // Never choose a write direction by declaration order when two mappings claim one inverse.
    if (
      entries.some(([key, other]) => key !== name && mappedInverseName(logical, key, other, relationships) === inverse)
    )
      continue;
    if (projected === relationships) projected = { ...relationships };
    projected[inverse] = {
      ...rel,
      partner: name,
      from: rel.to,
      to: rel.from,
      intersect: { ...rel.intersect, from: rel.intersect.to, to: rel.intersect.from },
      sdkEntityRole: inverse === rel.schemaName || rel.sdkEntityRole === 'Referenced' ? 'Referencing' : 'Referenced',
    };
  }
  return projected;
}

let activityTemplates = null;
const templateKey = (t) => JSON.stringify(t);
// The shape one standard regarding relationship gives a table with activities: its schema and navigation names without the
// table's own names, and its cascade. null when the schema name does not start with the table's schema name.
function activityShape(rel, tables) {
  const schema = tables[rel.referencedEntity]?.schemaName;
  const at = rel.referencingNavigation.indexOf(`_${rel.referencedEntity}`);
  if (!schema || !rel.schemaName.startsWith(`${schema}_`) || rel.referencedNavigation !== rel.schemaName || at < 0)
    return null;
  return {
    activity: rel.referencingEntity,
    attribute: rel.referencingAttribute,
    suffix: rel.schemaName.slice(schema.length + 1),
    head: rel.referencingNavigation.slice(0, at + 1),
    tail: rel.referencingNavigation.slice(at + 1 + rel.referencedEntity.length),
    cascade: rel.cascade,
  };
}

/**
 * The relationships a table created with HasActivities gets, one per activity table: the shape most of the standard tables
 * with activities share (Contact_Tasks, regardingobjectid_contact_task; Contact_ActivityPointers, regardingobjectid_contact).
 * Live cov9-writes/1797673579065 setup.relationship.task and .pointer name <Schema>_Tasks, regardingobjectid_<table>_task,
 * <Schema>_Emails and <Schema>_ActivityPointers for a table the Web API created.
 */
export function activityRelationshipTemplates() {
  if (activityTemplates) return activityTemplates;
  const { tables, relationships } = loadStandard();
  const votes = new Map();
  for (const rel of Object.values(relationships)) {
    if (rel.type !== 'one-to-many' || tables[rel.referencingEntity]?.primaryIdAttribute !== 'activityid') continue;
    const shape = rel.referencingAttribute === 'regardingobjectid' ? activityShape(rel, tables) : null;
    if (!shape) continue;
    const forActivity = votes.get(shape.activity) ?? new Map();
    votes.set(shape.activity, forActivity);
    const key = templateKey(shape);
    forActivity.set(key, { shape, count: (forActivity.get(key)?.count ?? 0) + 1 });
  }
  activityTemplates = deepFreeze(
    [...votes.values()].map((shapes) => [...shapes.values()].sort((a, b) => b.count - a.count)[0].shape),
  );
  return activityTemplates;
}

/**
 * The one-to-many relationship a form's subgrid names to a system table, where no source declares it: one the table
 * reference documents (Contact_Annotation, Account_Tasks), or one that a table with activities gets for each activity
 * table (x_order_Tasks). null for any other name.
 */
export function systemSubgridRelationship({ table, idColumn, relationship, target }) {
  const name = String(relationship ?? '').toLowerCase();
  const rel = standardRelationship(name);
  if (rel?.type === 'one-to-many' && rel.referencedEntity === table && rel.referencingEntity === target)
    return subgridSide(target, rel.referencedAttribute, rel.referencingAttribute, rel.schemaName);
  const activity = activityRelationshipTemplates().find(
    (template) => template.activity === target && name === `${table}_${template.suffix}`.toLowerCase(),
  );
  return activity ? subgridSide(target, idColumn, activity.attribute, relationship) : null;
}

const subgridSide = (entity, from, to, schemaName) => ({
  entity,
  from,
  to,
  many: true,
  schemaName,
  type: 'one-to-many',
});

// Standard navigations per store mappings object and table. They follow which of the related tables are mapped and nothing
// else of the state, so each entry keeps the tables its derivation asked about with each answer, and is rebuilt once an
// answer differs: a table added, dropped or left without a mapping, also when as many tables are mapped as before.
const standardNavCache = new WeakMap();
function standardNavsOf(store, name) {
  const mappings = store.state.mappings ?? {};
  let byName = standardNavCache.get(mappings);
  if (!byName) {
    byName = new Map();
    standardNavCache.set(mappings, byName);
  }
  const hit = byName.get(name);
  if (hit) {
    const { asked, answers } = hit;
    let at = 0;
    while (at < asked.length && Boolean(untrackedMember(mappings, asked[at])) === answers[at]) at++;
    if (at === asked.length) return hit.value;
  }
  const found = new Map();
  const value = standardRelationshipsFor(name, (other) => {
    let answer = found.get(other);
    if (answer === undefined) {
      answer = Boolean(untrackedMember(mappings, other));
      found.set(other, answer);
    }
    return answer;
  });
  byName.set(name, { asked: [...found.keys()], answers: [...found.values()], value });
  return value;
}

// Learn, Role and RoleTemplate table references. The security seed supplies roletemplate outside the standard
// file. Both navigations are added at query time, as every standard one: a stored one would show on the portal paths, which
// read the relationships of the mapping only.
const ROLE_TEMPLATE_ROLES = {
  schemaName: 'role_template_roles',
  referencedEntity: 'roletemplate',
  referencedAttribute: 'roletemplateid',
  referencedNavigation: 'role_template_roles',
  referencingEntity: 'role',
  referencingAttribute: 'roletemplateid',
  referencingNavigation: 'roletemplateid',
};

/**
 * A table's relationships as the Dataverse layer reads them: the mapping's own (own, by default the store's mapping) plus
 * the standard navigations the mapping lacks (own wins). Read-only; nothing is stored. dataverse false returns own
 * unchanged, which the portal paths keep reading.
 */
export function relationshipsOf(
  store,
  logical,
  own = untrackedMember(store.state.mappings, String(logical ?? '').toLowerCase())?.relationships,
  dataverse = true,
) {
  const base = own ?? {};
  const name = String(logical ?? '').toLowerCase();
  if (!dataverse || (!standardTableDef(name) && name !== 'roletemplate')) return base;
  const standard = standardNavsOf(store, name);
  if (
    (name === 'role' || name === 'roletemplate') &&
    untrackedMember(store.state.mappings, 'roletemplate')?.idColumn === 'roletemplateid' &&
    untrackedMember(store.state.mappings, 'role')?.idColumn === 'roleid'
  ) {
    const navigation = {};
    addOneToManyRelationships(navigation, ROLE_TEMPLATE_ROLES, name, () => true, {});
    return { ...navigation, ...standard, ...base };
  }
  let out = base;
  for (const nav of Object.keys(standard)) {
    if (Object.hasOwn(base, nav)) continue;
    if (out === base) out = { ...base };
    out[nav] = standard[nav];
  }
  return out;
}

// Standard tables inherit their fields from the built-in reference. A custom table can have a partial
// declaration too, including a field with its own read restrictions which must always win.
function completedElasticFields(mapping) {
  if (mapping.metadataAttributes === 'declared') return null;
  const extra = {};
  for (const attr of SYSTEM_ATTRIBUTES) {
    const column = attr.SchemaName.toLowerCase();
    if (Object.hasOwn(mapping.fields ?? {}, column) || Object.hasOwn(mapping.fieldMetadata ?? {}, column)) continue;
    const text = attr['@odata.type'].endsWith('.StringAttributeMetadata');
    extra[column] = {
      dataverseType: text ? 'nvarchar' : 'int',
      columnMetadata: {
        schemaName: attr.SchemaName,
        isCustomField: false,
        isManaged: true,
        isCustomizable: false,
        ...(text ? { maxLength: attr.MaxLength } : { minValue: attr.MinValue, maxValue: attr.MaxValue }),
      },
    };
  }
  return Object.keys(extra).length ? { ...extra, ...mapping.fields } : null;
}

// Keep a partial mapping in step with EntityDefinitions. Runtime paths such as partition lookup, expiry and
// plug-in registration consult the stored mapping directly. Dataverse navigations already inherit through
// relationshipsOf, so the portal keeps only the relationships the project declared.
export function completeElasticMappings(mappings, names = Object.keys(mappings)) {
  const tables = standardSchema().tables;
  for (const name of names) {
    const table = tables[name];
    const mapping = untrackedMember(mappings, name);
    if (mapping === undefined && table?.tableType === 'Elastic') {
      mappings[name] = mappingOf(table);
      continue;
    }
    if (!mapping || (mapping.tableType ?? mapping.dataverseMetadata?.TableType ?? table?.tableType) !== 'Elastic')
      continue;
    const fields = table ? null : completedElasticFields(mapping);
    if (mapping.tableType && mapping.alternateKeys?.length && !fields) continue;
    mappings[name] = {
      ...mapping,
      tableType: 'Elastic',
      ...(fields ? { fields } : {}),
      alternateKeys: mapping.alternateKeys?.length
        ? mapping.alternateKeys
        : [builtInKey(mapping.idColumn ?? table?.primaryIdAttribute ?? `${name}id`)],
    };
  }
}

/** A standard table without a mapping gets a stand-in mapping and an empty row list. Seeding twice gives the same state. */
export function seed(store) {
  const { state } = store;
  state.mappings ??= {};
  state.tables ??= {};
  const tables = standardSchema().tables;
  completeElasticMappings(state.mappings);
  const created = Object.keys(tables).filter((name) => !state.mappings[name]);
  for (const name of created) {
    state.mappings[name] = mappingOf(tables[name]);
    state.tables[name] ??= [];
  }
  // Relationships once every standard table has its mapping, so a navigation to a sibling standard table exists.
  const exists = (name) => Boolean(state.mappings[name]);
  for (const name of created) state.mappings[name].relationships = standardRelationshipsFor(name, exists);
  return state;
}

export function install(api) {
  api.recordHooks?.add('beforeWrite', standardCreateDefaults);
  // Organization composition discards installer results. Its unpublished graph
  // needs no returned snapshot; public install/reset calls remain detached.
  return api.store.transact(() => seed(api.store), { cloneResult: !api.store.isInitializing?.() });
}

export function reset(api) {
  // A reseed runs all resets in its own transaction and reads no answer.
  return api.store.transact(() => seed(api.store), { cloneResult: !api.store.inTransaction?.() });
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
export function describe() {
  return {
    name: 'dataverse-standard',
    version: 1,
    kind: 'dataverse-extension',
    level: 'contract',
    reason:
      'Seeds insert-only dataverseOnly stand-in mappings of the standard tables from the Microsoft Learn table reference (facts only); the platform tables themselves are not run.',
    requires: [],
    principal: 'none',
    stateOwner: 'store',
    lifecycle: 'in-process',
  };
}
