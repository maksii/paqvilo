// The table an SDK EntityReference is looked up in. Where a relationship has one possible target, Dataverse looks the id up
// there and ignores the name of the reference, as long as the name is a table (recorded over SOAP and in a sandbox plug-in,
// 2026-12-22 and 2026-12-31). A lookup to several tables uses the name.
import { DataError } from './data-error.mjs';
import { objectTypeCode, relationshipSchemaName } from './dataverse-metadata.mjs';
import { metadataCacheMiss } from './dataverse-operation-signatures.mjs';
import { standardFields, standardTableDef } from './dataverse-standard.mjs';

// Platform columns that point at several tables, of which an export may name only one.
const SHARED_COLUMNS = new Set([
  'customerid',
  'objectid',
  'ownerid',
  'parentcustomerid',
  'partyid',
  'record1id',
  'record2id',
  'regardingobjectid',
]);
const SHARED_KINDS = new Set(['customer', 'owner', 'partylist']);
// The messages that write one row, whether it is there or not.
const SINGLE_WRITES = new Set(['create', 'update']);
// Names that stand for the rows of several tables.
const SHARED_TARGETS = new Set(['activitypointer', 'owner', 'principal']);

/** Whether a relationship leads to one table: an owner is a user or a team, whichever the link names. */
export const leadsToOneTable = (rel) => Boolean(rel?.entity) && !['owner', 'principal'].includes(rel.entity);
/**
 * The relationships a portal write's binds are checked against. An export names the owner's navigation after its column or
 * leads it to the owner table, so an ownerid bind is checked as a lookup of the user or team it names.
 */
export function withOwnerNavigation(relationships, input, row, identity) {
  if (identity?.dataverse || input['ownerid@odata.bind'] === undefined || leadsToOneTable(relationships.ownerid))
    return relationships;
  const others = Object.entries(relationships).filter(([, rel]) => rel.from !== 'ownerid' || leadsToOneTable(rel));
  const entity = row.ownerid?.logical_name ?? 'systemuser';
  return { ...Object.fromEntries(others), ownerid: { entity, from: 'ownerid', many: false } };
}

const resolved = (store, name) => {
  try {
    return store.resolveMapping(name);
  } catch {
    return null;
  }
};

const namedTargets = (definition) => [
  definition?.targets,
  definition?.lookupTargets,
  definition?.target,
  definition?.columnMetadata?.targets,
];

// An export may leave out the definition of a standard column, or some of its targets.
const definitionsOf = (store, mapping, column) => [
  store.fieldDefinition(mapping.logicalName, column),
  standardFields(mapping.logicalName)?.[column],
];
/** The relationships of a lookup column, each with its navigation. */
const relationshipsOf = (store, mapping, column) =>
  Object.entries(store.relationshipsFor(mapping)).filter(([, rel]) => rel.many === false && rel.from === column);
/** The tables the definitions and the relationships of a lookup column name. */
function targetsOf(store, mapping, column, definitions) {
  const related = relationshipsOf(store, mapping, column).map(([, rel]) => rel.entity);
  return new Set([...definitions.flatMap(namedTargets), related].flat().filter(Boolean));
}

/** The one table a lookup column declares, or null when it declares none or several. */
function declaredTarget(store, mapping, column) {
  const definitions = definitionsOf(store, mapping, column);
  if (SHARED_COLUMNS.has(column) || definitions.some((item) => SHARED_KINDS.has(item?.dataverseType))) return null;
  const targets = targetsOf(store, mapping, column, definitions);
  const [target] = targets;
  return targets.size === 1 && !SHARED_TARGETS.has(target) && resolved(store, target) ? target : null;
}

/** Refuses a name that is no table. */
export function assertReferenceTable(store, name) {
  if (resolved(store, name)?.logicalName !== name && !standardTableDef(name)) throw metadataCacheMiss(store, name);
}

/** The table a reference named `name` in a lookup column is looked up in. */
function lookupReferenceTable(store, mapping, column, name) {
  const target = declaredTarget(store, mapping, column);
  if (!target || target === name) return name;
  // An empty name is ignored as well.
  if (name !== '') assertReferenceTable(store, name);
  return target;
}

const invalidParent = (mapping, column) =>
  new DataError(
    `Creating Entity with an invalid parent. Entity: ${schemaNameOf(mapping)}, ReferencingAttribute:${column}`,
    400,
    'InvalidLookup',
    { innerCode: '0x80040205' },
  );
/** The tables a custom lookup to several tables declares, or null for any other column. */
function severalTargets(store, mapping, column) {
  if (SHARED_COLUMNS.has(column) || standardFields(mapping.logicalName)?.[column]) return null;
  const definitions = definitionsOf(store, mapping, column);
  const targets = targetsOf(store, mapping, column, definitions);
  if (definitions[0]?.dataverseType === 'customer') targets.add('account').add('contact');
  return targets.size > 1 ? targets : null;
}
/**
 * Refuses a name that an owner or a custom lookup to several tables does not take (recorded 2026-12-31, two recordings of
 * two runs each). An owner and a customer are recorded in a Create and an Update only.
 */
function assertNamedTarget(store, mapping, column, name, operation) {
  const owner = column === 'ownerid';
  const customer = definitionsOf(store, mapping, column)[0]?.dataverseType === 'customer';
  if ((owner || customer) && !SINGLE_WRITES.has(operation)) return;
  const targets = owner ? new Set(['systemuser', 'team']) : severalTargets(store, mapping, column);
  // Names in another letter case are not recorded either.
  if (!targets || name !== name.toLowerCase()) return;
  const named = resolved(store, name);
  if (!named) assertReferenceTable(store, name);
  const table = named?.logicalName ?? name;
  if (targets.has(table)) return;
  if (!owner) throw invalidParent(mapping, column);
  const code = named?.dataverseMetadata?.ObjectTypeCode ?? objectTypeCode(table);
  const [message, innerCode] =
    operation === 'create'
      ? [`Invalid ownerIdType = ${code}`, '0x8004023b']
      : [
          `Invalid PrincipalType=${code}. Principal type must be either SystemUser, Team or Organization.`,
          '0x8004049e',
        ];
  throw new DataError(message, 400, 'InvalidLookup', { innerCode });
}

/** The refusal of a Create whose owner has no table name: the text lists the columns of the new row. */
function unnamedOwner(mapping, columns) {
  const names = [
    ...new Set([...columns, 'ownerid', mapping.idColumn, 'statecode', 'statuscode', 'owningbusinessunit']),
  ];
  return new DataError(
    `Unable to retrieve attribute=owneridtype for entityLogicalName=${mapping.logicalName}. ` +
      `Entity has Attribute Count=${names.length}. AttributeNames= ${names.join(', ')}`,
    400,
    'InvalidLookup',
    { innerCode: '0x80040530' },
  );
}
/**
 * The table of a reference with an empty name in a lookup to several tables, in a Create or an Update (same recordings): an
 * owner is looked up as a user, and a custom lookup is refused by its first relationship, whatever the id. '' for a column
 * or a message that is not recorded.
 */
function unnamedTable(store, mapping, column, id, { operation, columns }) {
  if (!SINGLE_WRITES.has(operation)) return '';
  if (column === 'ownerid') {
    const user = operation === 'create' && id && store.get('systemuser', id, { admin: true }, { skipPluginRead: true });
    if (user) throw unnamedOwner(mapping, columns);
    return 'systemuser';
  }
  const [first] = severalTargets(store, mapping, column) ? relationshipsOf(store, mapping, column) : [];
  if (!first) return '';
  throw new DataError(
    `Relationship ${relationshipSchemaName(mapping.logicalName, ...first)}, referencingEntity ${mapping.logicalName}: ` +
      `Attribute '${column}idtype' must not be NULL if attribute '${column}' is not NULL`,
    400,
    'InvalidLookup',
    { innerCode: '0x80040203' },
  );
}
/**
 * The table the reference `{ name, id }` of a write is looked up in, or '' for an empty name without a rule. `operation` is
 * 'create', 'update', 'upsert' or 'bulk', and undefined where the refusals of a name are not recorded; `columns` are the
 * columns the write sends.
 */
export function writtenReferenceTable(store, mapping, column, { name, id }, { operation, columns = [] } = {}) {
  const table = lookupReferenceTable(store, mapping, column, name);
  if (table === '') return unnamedTable(store, mapping, column, id, { operation, columns });
  if (operation) assertNamedTarget(store, mapping, column, table, operation);
  return table;
}

const schemaNameOf = (mapping) =>
  mapping.dataverseMetadata?.schemaName ??
  standardTableDef(mapping.logicalName)?.schemaName ??
  mapping.schemaName ??
  mapping.logicalName;
/** The refusal of a reference to a row that is not there: the SDK names the table by its schema name. */
export function missingReference(mapping, id, name = schemaNameOf(mapping)) {
  return new DataError(`Entity '${name}' With Id = ${id} Does Not Exist`, 404, 'NotFound', {
    id,
    innerCode: '0x80040217',
  });
}

const isParentCustomer = (mapping, column) => mapping.logicalName === 'contact' && column === 'parentcustomerid';

/** The parent customer of a contact has refusals of its own (same recording): of a table that cannot be one, */
export function assertParentCustomer(mapping, column, name) {
  if (isParentCustomer(mapping, column) && name !== 'account' && name !== 'contact')
    throw invalidParent(mapping, column);
}
/**
 * and of a contact that is not there. In an SDK Create or Update (`operation`) a missing owner is named by the logical name
 * of its table.
 */
export function missingLookup(mapping, column, target, id, operation) {
  if (isParentCustomer(mapping, column) && target.logicalName === 'contact')
    return new DataError('Contact does not exist.', 400, 'InvalidLookup', { innerCode: '0x80040503' });
  return missingReference(target, id, column === 'ownerid' && operation ? target.logicalName : undefined);
}
/** Whether a bulk message looks up the rows a lookup column names together: recorded for lookups to custom tables. */
export const lookedUpTogether = (column, target) =>
  !SHARED_COLUMNS.has(column) && !standardTableDef(target.logicalName);
/** The refusal of a bulk message whose references name rows that are not there: one for all, in the order of the targets. */
export const missingReferences = (mapping, ids) =>
  new DataError(`${mapping.logicalName} With Ids = ${ids.join(',')} Do Not Exist`, 404, 'NotFound', {
    innerCode: '0x80040217',
  });
