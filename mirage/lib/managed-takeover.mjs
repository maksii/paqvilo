// The unmanaged parts of an organization that a managed import takes over: its definition becomes theirs, also without
// OverwriteUnmanagedCustomizations, and its uninstall deletes them, whatever unmanaged solution holds them too (recorded
// 2026-12-24, two runs, for a column security profile, a web resource, a view, a column, a global choice and an environment
// variable with its value). What a Solution source defines cannot go while its files are there: it gets the definition of the
// source back, and a column loses its data. Dataverse has no sources; this is Mirage's own rule.
import { isApiTable } from './dataverse-custom-columns.mjs';
import { inSource, layerStack, managedLayerOf } from './dataverse-metadata-relationships.mjs';
import { managedSolutionIds } from './dataverse-solution-components.mjs';
import { standardGlobalOptionSets, standardTableDef } from './dataverse-standard.mjs';
import { standardTable } from './solution-standard.mjs';

const lower = (value) => String(value ?? '').toLowerCase();
const guid = (value) => lower(value?.id ?? value).replace(/[{}]/g, '');
const isManagedSource = (layer) => ['1', 'true'].includes(lower(layer.managed));

/** The behavior of each root table: 0 with all its parts, 1 without them, 2 the shell only (Learn "Solution Component"). */
export const tableBehaviors = (rootComponents = []) =>
  new Map(
    rootComponents
      .filter(({ type, schemaName }) => type === 1 && schemaName)
      .map(({ schemaName, behavior = 0 }) => [lower(schemaName), behavior]),
  );

// A column that the platform gives a table, such as the name of an account.
export const isPlatformColumn = (logical, name, { isCustomField }) =>
  isCustomField === false || Object.hasOwn(standardTableDef(logical)?.attributes ?? {}, name);

function platformRelationship(state, logical, name) {
  const mapping = state.mappings[logical];
  const [, side] =
    Object.entries(mapping?.relationships ?? {}).find(
      ([nav, rel]) => lower(rel.schemaName ?? rel.intersect?.entity ?? `${logical}_${nav}`) === lower(name),
    ) ?? [];
  if (!side) return true; // what it is cannot be told
  if (side.isCustomRelationship !== undefined) return side.isCustomRelationship === false;
  return side.intersect
    ? Boolean(standardTable(side.intersect.entity))
    : isPlatformColumn(logical, side.from, mapping.fields?.[side.from]?.columnMetadata ?? {});
}

const IS_PLATFORM = {
  entity: (_state, logical) => standardTable(logical),
  attribute: (state, logical, name) =>
    isPlatformColumn(logical, name, state.mappings[logical]?.fields?.[name]?.columnMetadata ?? {}),
  optionset: (_state, logical) =>
    Object.values(standardGlobalOptionSets()).some((set) => lower(set.name) === lower(logical)),
  relationship: platformRelationship,
  key: () => false,
};

// What a Solution source says of a part: { source, sources }, or undefined when none has it.
function sourceOf(schema, kind, logical, name) {
  const table = schema?.tables?.[logical];
  if (kind === 'entity') return table?.attributes?.[table.primaryIdAttribute] ?? table;
  if (kind === 'attribute') return table?.attributes?.[name];
  if (kind === 'optionset') return schema?.optionSets?.[lower(logical)];
  if (kind === 'relationship') return schema?.relationships?.[lower(name)];
  return (table?.keys ?? []).find((key) => lower(key.name) === lower(name));
}

/**
 * How a table, column, key, relationship or global choice belongs to the organization: partOwner(kind, logical, name) answers
 * `unmanaged` for one that only the organization itself or unmanaged solutions have, `source` for one of these that an unmanaged
 * Solution source defines, and '' for a part of the platform, of a managed solution or of a managed Solution source.
 */
function partOwners(api) {
  const { state } = api.store;
  const schema = typeof api.schema === 'function' ? api.schema() : api.schema;
  const layers = schema?.layers ?? [];
  const sourcesOf = (item) => {
    const files = [item?.source, ...(item?.sources ?? [])].filter(Boolean);
    return layers.filter((layer) => files.some((file) => inSource(file, layer)));
  };
  return (kind, logical, name = null) => {
    if (layerStack(managedLayerOf(api, kind, logical, name)).length || IS_PLATFORM[kind](state, logical, name))
      return '';
    const sources = sourcesOf(sourceOf(schema, kind, logical, name));
    if (sources.some(isManagedSource)) return '';
    return sources.length ? 'source' : 'unmanaged';
  };
}

/** The key or the primary name of a table, which goes only with the table. */
export const isPrimary = (mapping, name) =>
  name === mapping?.idColumn || mapping?.fields?.[name]?.columnMetadata?.isPrimaryName === true;

/**
 * What the managed Solution `archive` takes over of an organization (partOwners), and what of it the archive only names.
 *
 * A Solution lists a table in its XML also when it has no more than a view, a form or a column of it. Such a table is not the
 * Solution's: only one with all its parts (behavior 0) is taken over. Its key and its primary name are the table's. A column
 * or a key is the Solution's when solution.xml names its table with any behavior, a many-to-many relationship when it names one
 * of the two tables or the relationship, any other when it names the table of the lookup, and a choice when it names the choice.
 * Everything else stays as it is: an uninstall would delete it with its data.
 *
 * takes(kind, logical, name) is the owner that loses the part, or ''. isOnlyNamed tells the parts of the organization that the
 * archive names and does not take. isMember tells which of the imported members are components of the Solution.
 */
export function takeoverRules(api, archive) {
  if (archive.solution.managed !== true) return { takes: () => '', isOnlyNamed: () => false, isMember: () => true };
  const { state } = api.store;
  const ownerOf = partOwners(api);
  const roots = archive.manifest?.solution?.rootComponents ?? [];
  const behaviors = tableBehaviors(roots);
  const named = new Set(roots.map(({ type, schemaName }) => `${type}|${lower(schemaName)}`));
  const hasRelationship = (name) => {
    const rel = archive.relationships.find(({ schemaName }) => lower(schemaName) === lower(name));
    if (rel?.type !== 'many-to-many') return behaviors.has(lower(rel?.referencingEntity));
    return (
      named.has(`10|${lower(name)}`) || [rel.entity1, rel.entity2].some((logical) => behaviors.has(lower(logical)))
    );
  };
  const isTable = (kind, logical, name) =>
    kind === 'entity' || (kind === 'attribute' && isPrimary(state.mappings[logical], name));
  const has = (kind, logical, name) => {
    if (isTable(kind, logical, name)) return behaviors.get(lower(logical)) === 0;
    if (kind === 'optionset') return named.has(`9|${lower(logical)}`);
    return kind === 'relationship' ? hasRelationship(name) : behaviors.has(lower(logical));
  };
  const ownerOfPart = (kind, logical, name) =>
    isTable(kind, logical, name) ? ownerOf('entity', logical) : ownerOf(kind, logical, name);
  const takes = (kind, logical, name = null) => (has(kind, logical, name) ? ownerOfPart(kind, logical, name) : '');
  const isOnlyNamed = (kind, logical, name = null) =>
    !has(kind, logical, name) && ownerOfPart(kind, logical, name) !== '';
  const isMember = ({ kind, logical, name, created }) =>
    created || (kind !== 'optionset' && behaviors.has(lower(logical))) || !isOnlyNamed(kind, logical, name);
  return { takes, isOnlyNamed, isMember };
}

/**
 * The same for the row of a form, view, web resource, workflow, app, variable or connection reference: rowOwner(component). A row
 * does not tell which source wrote it, so with a managed source among them the answer for a source row is ''.
 */
export function rowOwners(api) {
  const { state } = api.store;
  const schema = typeof api.schema === 'function' ? api.schema() : api.schema;
  const ofSource = (schema?.layers ?? []).some(isManagedSource) ? '' : 'source';
  const { sourceSolutionComponents, sourceSeeded, componentOrigin, solutionPayloads } = state.dataverse ?? {};
  const managed = managedSolutionIds(state);
  const seeded = new Set(
    [state.simulator?.solutionData?.seededRows, sourceSeeded].flatMap((tables) =>
      Object.entries(tables ?? {}).flatMap(([table, ids]) => ids.map((id) => `${table}/${guid(id)}`)),
    ),
  );
  return ({ logical, id }) => {
    const key = `${logical}/${guid(id)}`;
    if (managed.has(guid(componentOrigin?.[guid(id)]))) return '';
    if ((solutionPayloads?.[guid(id)]?.layers ?? []).some((layer) => managed.has(guid(layer.solutionId)))) return '';
    return sourceSolutionComponents?.baseline?.[key] || seeded.has(key) ? ofSource : 'unmanaged';
  };
}

/**
 * The same doubt for the uninstall of a managed Solution source: a table or a global choice that the organization made itself is
 * its own unless `rootComponents`, of the source, claim it. isKept(logical) tells it of a table as a whole, isUnclaimed(logical)
 * of its columns and relationships, isKeptChoice(name) of a choice.
 */
export function keptFromSource(state, rootComponents) {
  const behaviors = tableBehaviors(rootComponents);
  const choices = new Set(rootComponents.filter(({ type }) => type === 9).map(({ schemaName }) => lower(schemaName)));
  const made = new Set(Object.keys(state.dataverse?.globalOptionSets ?? {}).map(lower));
  return {
    isKept: (logical) => isApiTable(state.mappings[logical]) && behaviors.get(logical) !== 0,
    isUnclaimed: (logical) => isApiTable(state.mappings[logical]) && !behaviors.has(logical),
    isKeptChoice: (name) => made.has(lower(name)) && !choices.has(lower(name)),
  };
}
