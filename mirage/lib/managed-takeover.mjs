// The unmanaged parts of an organization that a managed import takes over: its definition becomes theirs, also without
// OverwriteUnmanagedCustomizations, and its uninstall deletes them, whatever unmanaged solution holds them too (recorded
// 2026-12-24, two runs, for a column security profile, a web resource, a view, a column, a global choice and an environment
// variable with its value). What a Solution source defines cannot go while its files are there: it gets the definition of the
// source back, and a column loses its data. Dataverse has no sources; this is Mirage's own rule.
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
export function partOwners(api) {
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
