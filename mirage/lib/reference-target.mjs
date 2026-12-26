// The table an SDK EntityReference is looked up in. Where a relationship has one possible target, Dataverse looks the id up
// there and ignores the name of the reference, as long as the name is a table (recorded over SOAP and in a sandbox plug-in,
// 2026-12-22). A lookup to several tables uses the name.
import { DataError } from './data-error.mjs';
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

/** The one table a lookup column declares, or null when it declares none or several. */
function declaredTarget(store, mapping, column) {
  // An export may leave out the definition of a standard column, or some of its targets.
  const definitions = [
    store.fieldDefinition(mapping.logicalName, column),
    standardFields(mapping.logicalName)?.[column],
  ];
  if (SHARED_COLUMNS.has(column) || definitions.some((item) => SHARED_KINDS.has(item?.dataverseType))) return null;
  const related = Object.values(store.relationshipsFor(mapping)).filter(
    (rel) => rel.many === false && rel.from === column,
  );
  const targets = new Set(
    [...definitions.flatMap(namedTargets), related.map((rel) => rel.entity)].flat().filter(Boolean),
  );
  const [target] = targets;
  return targets.size === 1 && !SHARED_TARGETS.has(target) && resolved(store, target) ? target : null;
}

/** Refuses a name that is no table, where the name is otherwise ignored. */
export function assertReferenceTable(store, name) {
  if (resolved(store, name)?.logicalName !== name && !standardTableDef(name)) throw metadataCacheMiss(store, name);
}

/** The table a reference named `name` in a lookup column is looked up in. */
export function lookupReferenceTable(store, mapping, column, name) {
  const target = declaredTarget(store, mapping, column);
  if (!target || target === name) return name;
  assertReferenceTable(store, name);
  return target;
}

/** The refusal of a reference to a row that is not there: the SDK names the table by its schema name. */
export function missingReference(mapping, id) {
  const name =
    mapping.dataverseMetadata?.schemaName ??
    standardTableDef(mapping.logicalName)?.schemaName ??
    mapping.schemaName ??
    mapping.logicalName;
  return new DataError(`Entity '${name}' With Id = ${id} Does Not Exist`, 404, 'NotFound', {
    id,
    innerCode: '0x80040217',
  });
}

const isParentCustomer = (mapping, column) => mapping.logicalName === 'contact' && column === 'parentcustomerid';

/** The parent customer of a contact has refusals of its own (same recording): of a table that cannot be one, */
export function assertParentCustomer(mapping, column, name) {
  if (isParentCustomer(mapping, column) && name !== 'account' && name !== 'contact')
    throw new DataError(
      `Creating Entity with an invalid parent. Entity: Contact, ReferencingAttribute:${column}`,
      400,
      'InvalidLookup',
      { innerCode: '0x80040205' },
    );
}
/** and of a contact that is not there. */
export const missingLookup = (mapping, column, target, id) =>
  isParentCustomer(mapping, column) && target.logicalName === 'contact'
    ? new DataError('Contact does not exist.', 400, 'InvalidLookup', { innerCode: '0x80040503' })
    : missingReference(target, id);
