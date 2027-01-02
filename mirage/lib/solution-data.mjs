import { assertKnownOptions } from './known-options.mjs';
import { requiredArgument } from './required-argument.mjs';
import { assertSignal, throwIfAborted } from './start-signal.mjs';
import {
  apiRelationships,
  applyCustomColumns,
  numberAddedColumns,
  restoreApiRelationships,
} from './dataverse-custom-columns.mjs';
import { reconcilePermissionDiagnostics } from './state-import.mjs';
import { compactBuiltinPresets } from './presets.mjs';
import {
  scanSolutionSources,
  buildSolutionSchema,
  tableFields,
  tableColumnDefaults,
  assertReadableRoots,
} from './solution-schema.mjs';
import { SITE_MEMBERSHIPS } from './platform-tables.mjs';
import { pluralizeEntitySetName, standardTable } from './solution-standard.mjs';
import { forgetClosing, isSwitchedOff, resolveScopedRelationship, scopeRelationship } from './permissions.mjs';
import { withKeptChanges } from './kept-source-columns.mjs';
import { sourceRecordId } from './source-record-id.mjs';
import { hasInvalidSecretValue } from './secret-reference.mjs';
import { untrackedEntries } from './state-tracking.mjs';
import {
  assertRowsHaveKey,
  assertSameIdentity,
  conflictsOf,
  isNamedOnly,
  keySource,
  packStatements,
  presetStatements,
  takeStatements,
  withNamedRelationships,
  withStoredKey,
} from './mapping-statements.mjs';
import { cloneStateData, copyPlainGraph } from './state-clone.mjs';
export { sourceRecordId };

const id = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const SCOPED = new Set(['contact', 'account', 'parent']);
const ENV_DEFINITION = 'environmentvariabledefinition';
const ENV_VALUE = 'environmentvariablevalue';
const CONNECTION_REFERENCE = 'connectionreference';

function mappingFor(schema, name) {
  const table = schema.tables[name];
  const mapping = {
    entitySet: table.entitySet,
    entitySetSource: table.entitySetSource,
    idColumn: table.primaryIdAttribute,
    idColumnSource: table.primaryIdSource,
    relationships: {},
    entitySetInferred: ['pluralized', 'intersect'].includes(table.entitySetSource),
    idColumnInferred: table.primaryIdSource === 'convention',
    metadataSources: [...table.sources],
    schemaComplete: table.schemaComplete,
  };
  // The table's SchemaName (privilege nouns, metadata SchemaName) travels with the mapping, so the store resolves it without the schema.
  if (table.schemaName) mapping.dataverseMetadata = { schemaName: table.schemaName };
  if (table.ownership !== undefined) mapping.ownership = table.ownership;
  if (table.tableType !== undefined) mapping.tableType = table.tableType;
  if (table.isVirtual !== undefined) mapping.isVirtual = table.isVirtual;
  addDataverseMetadata(mapping, table);
  mapping.inferred = mapping.entitySetInferred || mapping.idColumnInferred;
  if (table.primaryNameAttribute) {
    mapping.nameColumn = table.primaryNameAttribute;
    mapping.nameColumnSource = table.primaryNameSource;
  }
  if (table.isIntersect) mapping.intersect = true;
  if (table.isIntersect && SITE_MEMBERSHIPS.includes(name)) mapping.siteMembership = true;
  // The table's display name by language (Entity.xml LocalizedNames): services that show a table type use it.
  if (table.labels && Object.keys(table.labels).length) mapping.labels = copyPlainGraph(table.labels);
  // Alternate keys (Web API key addressing and uniqueness) with the defining file.
  addAlternateKeys(mapping, table);
  // A created row receives the same column defaults as a seeded row (tableColumnDefaults):
  // two-option/choice AppDefaultValue, then the active state with its default status reason.
  const columnDefaults = tableColumnDefaults(table.attributes);
  if (Object.keys(columnDefaults).length) mapping.recordDefaults = columnDefaults;
  addStateDefaults(mapping, table);
  return mapping;
}

function addDataverseMetadata(mapping, table) {
  const sourceProperties = {
    dataSourceId: 'DataSourceId',
    dataProviderId: 'DataProviderId',
    changeTrackingEnabled: 'ChangeTrackingEnabled',
    isOptimisticConcurrencyEnabled: 'IsOptimisticConcurrencyEnabled',
  };
  for (const [source, property] of Object.entries(sourceProperties))
    if (table[source] !== undefined) {
      if (mapping.dataverseMetadata == null) mapping.dataverseMetadata = {};
      mapping.dataverseMetadata[property] = table[source];
    }
}

function addAlternateKeys(mapping, table) {
  const keys = Object.values(table.keys ?? {});
  if (!keys.length) return;
  mapping.alternateKeys = keys.map((key) => ({
    name: key.name,
    ...(key.schemaName ? { schemaName: key.schemaName } : {}),
    attributes: [...key.attributes],
    source: key.source,
  }));
}

function addStateDefaults(mapping, table) {
  const state = table.attributes.statecode;
  const states = state?.type === 'state' ? (state.optionSet?.states ?? []) : [];
  const valid = states.filter((s) => Number.isInteger(s.value) && Number.isInteger(s.defaultStatus));
  if (!valid.length) return;
  mapping.stateStatusDefaults = Object.fromEntries(valid.map((s) => [s.value, s.defaultStatus]));
  const active = valid.find((s) => s.value === 0);
  if (active) mapping.recordDefaults = { ...mapping.recordDefaults, statecode: 0, statuscode: active.defaultStatus };
}

/**
 * Import table identities, columns and relationships from ordered solution layers.
 * Later layers replace the columns and table properties they export; omitted
 * properties keep earlier values. Unpacked directories, XML files and solution
 * ZIPs are supported; nothing is written outside an optional parse cache.
 * A root that cannot be read rejects; `allowUnreadableRoots: true` reports it in `diagnostics` instead.
 * An aborted `signal` rejects with an AbortError before the next root is read.
 */
export async function importSolutionData(
  roots = [],
  {
    entities,
    cacheFile,
    cache,
    order = 'explicit',
    lcid = 1033,
    scan,
    schema,
    sideHashes,
    allowUnreadableRoots = false,
    signal,
    ...unknown
  } = {},
) {
  assertKnownOptions('importSolutionData(roots, options)', unknown, [
    'entities',
    'cacheFile',
    'cache',
    'order',
    'lcid',
    'scan',
    'schema',
    'sideHashes',
    'allowUnreadableRoots',
    'signal',
  ]);
  assertSignal('importSolutionData(roots, options)', signal);
  throwIfAborted(signal);
  if (typeof roots === 'string') roots = [roots];
  scan ??= await scanSolutionSources(roots, { cacheFile, cache, order, signal });
  throwIfAborted(signal);
  if (!allowUnreadableRoots) assertReadableRoots(scan);
  schema ??= buildSolutionSchema(scan, { lcid, sideHashes });

  const mappings = {};
  for (const name of Object.keys(schema.tables).sort(/* NOSONAR: preserve default string coercion */))
    mappings[name] = mappingFor(schema, name);
  const relationships = {};
  for (const [key, rel] of Object.entries(schema.relationships)) {
    mapRelationship(key, rel, mappings, relationships);
  }
  const wanted = entities ? new Set(entities.map((e) => String(e).toLowerCase())) : null;
  const filtered = wanted
    ? Object.fromEntries(Object.entries(mappings).filter(([name]) => wanted.has(name)))
    : mappings;
  const environmentVariables = schema.environmentVariables;
  const connectionReferences = schema.connectionReferences ?? [];
  const values = Object.values(filtered);
  return {
    roots: scan.inputs
      .filter((input) => input.type !== 'missing' && input.type !== 'unsupported')
      .map((input) => input.input),
    layers: schema.layers,
    order: scan.order,
    fingerprint: schema.fingerprint,
    contentFingerprint: schema.contentFingerprint,
    mappings: filtered,
    relationships,
    environmentVariables,
    connectionReferences,
    diagnostics: schema.diagnostics,
    schema,
    stats: {
      files: scan.layers.reduce((sum, layer) => sum + layer.documents.length, 0),
      layers: scan.layers.length,
      entities: values.length,
      relationships: Object.keys(relationships).length,
      standardRelationships: schema.standardRelationships,
      exactEntitySets: values.filter((m) => !m.entitySetInferred).length,
      exactPrimaryIds: values.filter((m) => !m.idColumnInferred).length,
      completeTables: values.filter((m) => m.schemaComplete).length,
      environmentVariables: environmentVariables.length,
      connectionReferences: connectionReferences.length,
      cache: scan.cache?.stats,
    },
  };
}

/* NOSONAR */ function mapRelationship(key, rel, mappings, relationships) {
  if (rel.type === 'one-to-many') {
    relationships[key] = {
      schemaName: rel.schemaName,
      type: 'one-to-many',
      referencingEntity: rel.referencingEntity,
      referencedEntity: rel.referencedEntity,
      referencingAttribute: rel.referencingAttribute,
      referencedAttribute: rel.referencedAttribute,
      referencingNavigation: rel.referencingNavigation,
      referencedNavigation: rel.referencedNavigation,
      // The Solution's cascade configuration ({ assign, delete, archive, reparent, share,
      // unshare, rollupView }, CascadeType names as exported), on the relationship and on
      // both navigation sides; absent when the source states none (standard fallbacks).
      ...(rel.cascade ? { cascade: { ...rel.cascade } } : {}),
      ...(rel.polymorphic ? { polymorphic: true } : {}),
      source: rel.source,
      ...(rel.sources?.length > 1 ? { sources: rel.sources } : {}),
      ...(rel.standardFallback ? { standardFallback: true } : {}),
    };
    const child = mappings[rel.referencingEntity],
      parent = mappings[rel.referencedEntity];
    child.relationships[rel.referencingNavigation] = {
      entity: rel.referencedEntity,
      from: rel.referencingAttribute,
      to: rel.referencedAttribute,
      many: false,
      schemaName: rel.schemaName,
      type: 'many-to-one',
      partner: rel.referencedNavigation,
      ...(rel.cascade ? { cascade: { ...rel.cascade } } : {}),
      ...(rel.polymorphic ? { polymorphic: true } : {}),
      ...(rel.isHierarchical ? { hierarchical: true } : {}),
    };
    parent.relationships[rel.referencedNavigation] = {
      entity: rel.referencingEntity,
      from: rel.referencedAttribute,
      to: rel.referencingAttribute,
      many: true,
      schemaName: rel.schemaName,
      type: 'one-to-many',
      partner: rel.referencingNavigation,
      ...(rel.cascade ? { cascade: { ...rel.cascade } } : {}),
      ...(rel.polymorphic ? { polymorphic: true } : {}),
      ...(rel.isHierarchical ? { hierarchical: true } : {}),
    };
    return;
  }
  relationships[key] = {
    schemaName: rel.schemaName,
    type: 'many-to-many',
    intersectEntity: rel.intersectEntity,
    entity1: rel.entity1,
    entity2: rel.entity2,
    attribute1: rel.attribute1,
    attribute2: rel.attribute2,
    navigation1: rel.navigation1,
    navigation2: rel.navigation2,
    source: rel.source,
    ...(rel.sources?.length > 1 ? { sources: rel.sources } : {}),
    ...(rel.intersectAttributesInferred ? { intersectAttributesInferred: true } : {}),
  };
  const first = mappings[rel.entity1],
    second = mappings[rel.entity2];
  first.relationships[rel.navigation1] = {
    entity: rel.entity2,
    from: first.idColumn,
    to: second.idColumn,
    many: true,
    intersect: { entity: rel.intersectEntity, from: rel.attribute1, to: rel.attribute2 },
    schemaName: rel.schemaName,
    type: 'many-to-many',
    partner: rel.navigation2,
  };
  if (first !== second || rel.navigation1 !== rel.navigation2)
    second.relationships[rel.navigation2] = {
      entity: rel.entity1,
      from: second.idColumn,
      to: first.idColumn,
      many: true,
      intersect: { entity: rel.intersectEntity, from: rel.attribute2, to: rel.attribute1 },
      schemaName: rel.schemaName,
      type: 'many-to-many',
      partner: rel.navigation1,
    };
}

/**
 * Where the overriding environment variable values of a runtime come from, the winning layer first: each has the
 * `where` a message names and the `values` it sets. `deployments` are the active deployment profiles.
 */
export const environmentVariableLayers = ({ local, startupProfile, configured, deployments = [] }) => [
  { where: 'a local override of this state (/_sim/)', values: local },
  { where: `startup profile '${startupProfile?.name}'`, values: startupProfile?.environmentVariables },
  { where: 'the setting environmentVariables', values: configured },
  ...deployments.map((active) => ({
    where: `deployment profile '${active?.profile}'`,
    values: active?.environmentVariables,
  })),
];

/** The refusal of a Secret variable with a plain value, naming what holds the value and never the value itself. */
function literalSecret(variable, layers) {
  const invalid = (value) => hasInvalidSecretValue(variable.type, value);
  const sets = ({ values }) =>
    Object.entries(values ?? {}).some(
      ([name, value]) => name.toLowerCase() === variable.schemaName.toLowerCase() && invalid(value),
    );
  const inSolution = invalid(variable.defaultValue)
    ? variable.source && `the Solution file ${variable.source} (default value)`
    : invalid(variable.value) && variable.valueSource && `the Solution file ${variable.valueSource}`;
  const where = inSolution || layers.find(sets)?.where || 'an override';
  return new Error(
    `Secret environment variable ${variable.schemaName} requires a Key Vault secret reference; ${where} holds a plain value. Replace it with a reference such as https://<vault>.vault.azure.net/secrets/<name>, or remove it.`,
  );
}

/**
 * Rows that solution layers contribute to bootstrapped tables: environment variables and connection references. A
 * connection reference the Solution declares is seeded with `connectionid: null`; a deployment-profile entry of the
 * same logical name binds it (its ConnectionId and ConnectorId win), as PAC deployment settings do. `variableLayers`
 * (environmentVariableLayers) only names where a refused value of `environmentVariables` was set.
 */
export function solutionSeedRows(
  metadata,
  { environmentVariables: overrides = {}, connectionReferences = [], variableLayers = [] } = {},
) {
  const definitions = [],
    values = [];
  const local = new Map(Object.entries(overrides ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
  for (const variable of metadata.environmentVariables ?? []) {
    const definitionId = sourceRecordId(ENV_DEFINITION, variable.schemaName);
    const localValue = local.get(variable.schemaName.toLowerCase());
    if (hasInvalidSecretValue(variable.type, variable.defaultValue, variable.value, localValue))
      throw literalSecret(variable, variableLayers);
    definitions.push(
      Object.fromEntries(
        Object.entries({
          environmentvariabledefinitionid: definitionId,
          schemaname: variable.schemaName,
          displayname: variable.displayName,
          description: variable.description,
          type: variable.type,
          defaultvalue: variable.defaultValue,
          isrequired: variable.isRequired,
          secretstore: variable.secretStore,
          valueschema: variable.valueSchema,
          ismanaged: variable.managed === true,
          statecode: 0,
          statuscode: 1,
        }).filter(([, value]) => value !== undefined),
      ),
    );
    if (localValue !== undefined || variable.value !== undefined)
      values.push({
        environmentvariablevalueid: variable.valueId ?? sourceRecordId(ENV_VALUE, variable.schemaName),
        environmentvariabledefinitionid: definitionId,
        schemaname: variable.schemaName,
        value: String(localValue ?? variable.value),
        ismanaged: variable.valueManaged === true,
        statecode: 0,
        statuscode: 1,
      });
  }
  const seeds = definitions.length ? { [ENV_DEFINITION]: definitions, [ENV_VALUE]: values } : {};
  const declared = new Map(
    (metadata.connectionReferences ?? []).map((reference) => [reference.logicalName.toLowerCase(), reference]),
  );
  const bound = new Map(connectionReferences.map((reference) => [reference.logicalName.toLowerCase(), reference]));
  const names = [...new Set([...declared.keys(), ...bound.keys()])];
  if (names.length)
    seeds.connectionreference = names.map((name) => {
      const solution = declared.get(name),
        profile = bound.get(name);
      return Object.fromEntries(
        Object.entries({
          connectionreferenceid: sourceRecordId('connectionreference', name),
          connectionreferencelogicalname: profile?.logicalName ?? solution.logicalName,
          connectionreferencedisplayname: solution?.displayName,
          description: solution?.description,
          connectionid: profile?.connectionId ?? null,
          connectorid: profile?.connectorId ?? solution?.connectorId,
          ismanaged: solution?.managed === true,
          statecode: 0,
          statuscode: 1,
        }).filter(([, value]) => value !== undefined),
      );
    });
  return seeds;
}

const fieldsWithoutProvenance = (schema, name) => tableFields(schema, name, { provenance: false });

/**
 * Merge imported metadata into a state. Imported (non user-configured) mappings are
 * replaced by the current layers; user-configured mappings are kept. Source-derived
 * rows (environment variables) are upserted and previously seeded rows that left
 * the source are removed; other rows are never touched. `webApiTables` selects the
 * tables whose complete column metadata is stored on the mapping (`fieldMetadata`
 * and `schemaComplete`) for Web API attribute validation.
 */
export function applySolutionData(
  state = requiredArgument('applySolutionData(state, metadata)', 'a runtime state'),
  metadata = requiredArgument('applySolutionData(state, metadata)', 'the importSolutionData result'),
  {
    webApiTables,
    environmentVariables,
    connectionReferences,
    variableLayers,
    presetLibrary,
    owned = false,
    ...unknown
  } = {},
) {
  assertKnownOptions('applySolutionData(state, metadata, options)', unknown, [
    'webApiTables',
    'environmentVariables',
    'connectionReferences',
    'variableLayers',
    'presetLibrary',
    'owned',
  ]);
  const input = {
    ...state,
    presets: compactBuiltinPresets(state.presets ?? {}, presetLibrary),
  };
  const result = owned ? input : cloneStateData(input, { forkTables: true });
  result.mappings ??= {};
  result.tables ??= {};
  result.simulator ??= {};
  const previous = result.simulator.solutionData ?? {};
  const importDiagnostics = [];
  const imported = (mapping) =>
    mapping && mapping.userConfigured !== true && (mapping.inferred === true || Array.isArray(mapping.metadataSources));
  // A table the Dataverse API seeded (dataverseOnly or a standard table) is a stand-in until a Solution defines it; a table
  // created through the metadata API is the user's and stays.
  const dataverseSeeded = (mapping) =>
    (mapping?.dataverseOnly === true || mapping?.standardTable === true) &&
    mapping.dataverseMetadata?.createdByMetadataApi !== true;
  const solutionRelationships = new Set(previous.relationshipMappings ?? []),
    relationshipsTaken = [];
  applyImportedMappings({
    result,
    metadata,
    webApiTables,
    solutionRelationships,
    relationshipsTaken,
    diagnostics: importDiagnostics,
    imported,
    dataverseSeeded,
  });
  const seeded = applySolutionSeeds(
    result,
    metadata,
    previous,
    { environmentVariables, connectionReferences, variableLayers },
    importDiagnostics,
  );
  // Imported table permissions in configured mode: resolve scopes from relationships.
  const permissions = result.permissions ?? [];
  const resolved = resolveImportedPermissions(permissions, metadata, result);
  // How this start read the files (parsed or cached) is no fact about the Solution: a restart would change the state.
  const { cache: _cache, ...stats } = metadata.stats ?? {}; // NOSONAR: the omitted member
  result.simulator.solutionData = {
    roots: metadata.roots,
    stats: metadata.stats && stats,
    fingerprint: metadata.fingerprint,
    ...(metadata.contentFingerprint !== undefined ? { contentFingerprint: metadata.contentFingerprint } : {}),
    ...(Object.keys(seeded).length ? { seededRows: seeded } : {}),
    ...(relationshipsTaken.length ? { relationshipMappings: relationshipsTaken } : {}),
  };
  // Solution diagnostics describe the current layers only; earlier imports are replaced: a stored finding this apply
  // reports again (a re-applied layer's connector or inventory warning) is the earlier import's copy of it.
  const current = [...importDiagnostics, ...metadata.diagnostics];
  const reported = new Set(current.map((d) => JSON.stringify(d)));
  result.simulator.importDiagnostics = [
    ...(result.simulator.importDiagnostics ?? []).filter(
      (d) => !resolved.has(d.id) && !String(d.code ?? '').startsWith('SOLUTION_') && !reported.has(JSON.stringify(d)),
    ),
    ...current,
  ];
  applyPresetMappings(result.presets, metadata.mappings);
  numberAddedColumns(result, metadata.schema);
  return reconcilePermissionDiagnostics(applyCustomColumns(result));
}

function applyImportedMappings({
  result,
  metadata,
  webApiTables,
  solutionRelationships,
  relationshipsTaken,
  diagnostics,
  imported,
  dataverseSeeded,
}) {
  // What the metadata API wrote on the mappings replaced here.
  const created = apiRelationships(result.mappings);
  for (const [name, mapping] of Object.entries(metadata.mappings)) {
    const before = result.mappings[name] && { ...result.mappings[name] };
    assertStateIdentity(result, name, mapping, dataverseSeeded);
    applyCurrentMapping(name, mapping, {
      resultMappings: result.mappings,
      solutionRelationships,
      relationshipsTaken,
      imported,
      dataverseSeeded,
      schema: metadata.schema,
    });
    assertRowsHaveKey(result, name, before, result.mappings[name], () => SOLUTIONS);
    // Asking for the key hands no table out (state-tracking.mjs): a start copies only the tables it changes. The web role
    // memberships are derived until one changes: an empty table would hide them (site-tables.mjs contactRoleAssignments).
    if (!Object.hasOwn(result.tables, name) && !SITE_MEMBERSHIPS.includes(name)) result.tables[name] = [];
  }
  resetRemovedMappings(result.mappings, metadata.mappings, diagnostics);
  restoreApiRelationships(result.mappings, created);
  applyWebApiFieldMetadata(result.mappings, metadata.schema, webApiTables, imported);
}

// The mapping the Solutions give a table, with what a data pack added to the imported one before it (`existing`).
function importedMapping(existing, mapping, { seeded, schema, name }) {
  const { fieldMetadata: _f, schemaComplete: _c, ...rest } = mapping; // NOSONAR: binding is excluded from the rest object or is a placeholder
  const next = copyPlainGraph(rest);
  if (!existing) return next;
  // A pack can supply structural order from CSDL independently of the Solution's field definitions.
  if (Object.hasOwn(existing, 'odataPropertyOrder') && !Object.hasOwn(mapping, 'odataPropertyOrder'))
    next.odataPropertyOrder = copyPlainGraph(existing.odataPropertyOrder);
  // Columns a data pack declared on the imported table (mapping fields, docs/data-packs.md) stay declared; a column the
  // Solution itself declares keeps the Solution's definition. A Dataverse-seeded stand-in's own fields are replaced.
  const packFields = seeded ? null : packDeclaredFields(existing.fields, schema, name);
  if (packFields) next.fields = packFields;
  // So does the name column that a data pack declared and the Solution leaves open.
  const wasNamedOnly = isNamedOnly(existing) || isRemovedMapping(existing);
  const isDeclaredName = !seeded && existing.nameColumnSource === undefined && mapping.nameColumn === undefined;
  if (existing.nameColumn !== undefined && (isDeclaredName || (wasNamedOnly && isNamedOnly(mapping))))
    next.nameColumn = existing.nameColumn;
  const taken = takeStatements(next, packStatements(existing));
  return taken.length && isNamedOnly(mapping) ? withNamedRelationships(next, mapping) : withStoredKey(next, existing);
}

const SOLUTIONS = 'the Solution metadata';
// What a dataset, a preset or the project states in a mapping of the state. What an earlier import, the platform or the
// runtime put there has another source or mark, and is none of their statements.
function stateStatements(mapping, isStandIn) {
  if (!mapping || mapping.userConfigured === true) return {};
  const { solutionRelationships: _r, ...own } = mapping; // NOSONAR: the omitted member
  const placed = packStatements(own);
  if (
    mapping.inferred === true ||
    mapping.metadataSources?.length ||
    mapping.modelDrivenSource === true ||
    isStandIn(mapping)
  )
    return placed;
  return {
    ...placed,
    ...(mapping.entitySetSource === undefined && { entitySet: mapping.entitySet }),
    ...(mapping.idColumnSource === undefined && { idColumn: mapping.idColumn }),
  };
}

// A Solution that comes after them is refused for another key or entity set, as they are in a new state, where they come
// second.
function assertStateIdentity(state, table, mapping, isStandIn) {
  const stated = stateStatements(state.mappings[table], isStandIn);
  assertSameIdentity(
    table,
    { mapping: stated, source: (property) => keySource(state, table, property) },
    { mapping, source: () => SOLUTIONS },
  );
}

function applyCurrentMapping(
  name,
  mapping,
  { resultMappings, solutionRelationships, relationshipsTaken, imported, dataverseSeeded, schema },
) {
  const existing = resultMappings[name];
  if (existing?.solutionRelationships && isNamedOnly(mapping)) {
    resultMappings[name] = withNamedRelationships(existing, mapping);
    return;
  }
  if (!existing || imported(existing) || dataverseSeeded(existing) || existing.solutionRelationships) {
    resultMappings[name] = importedMapping(existing, mapping, { seeded: dataverseSeeded(existing), schema, name });
    return;
  }
  // A Solution N:N intersect stays one when a data pack or project maps the table first: association rights,
  // intersect messages and metadata follow the declaration, not the order the mappings arrived in.
  for (const key of ['nameColumn', 'alternateKeys', 'recordDefaults', 'stateStatusDefaults', 'labels', 'intersect'])
    if (existing[key] === undefined && mapping[key] !== undefined) existing[key] = copyPlainGraph(mapping[key]);
  if (existing.userConfigured !== true) takeStatements(existing, mapping);
  if (
    mapping.relationships !== undefined &&
    (existing.relationships === undefined || solutionRelationships.has(name))
  ) {
    existing.relationships = copyPlainGraph(mapping.relationships);
    relationshipsTaken.push(name);
  }
}

// The fields of an imported mapping that its Solution table does not declare (case-insensitive), or null when none.
function packDeclaredFields(fields, schema, name) {
  if (!fields || typeof fields !== 'object') return null;
  const declared = new Set(Object.keys(schema ? tableFields(schema, name) : {}).map((key) => key.toLowerCase()));
  const kept = Object.entries(fields).filter(([key]) => !declared.has(key.toLowerCase()));
  return kept.length ? copyPlainGraph(Object.fromEntries(kept)) : null;
}

/** Whether this is what resetRemovedMappings leaves for a table that the Solutions no longer define. */
export const isRemovedMapping = (mapping) =>
  mapping?.inferred === true &&
  mapping.userConfigured !== true &&
  mapping.entitySetInferred !== undefined &&
  !mapping.metadataSources;

// The name column and the columns of a table that the Solutions only named: a data pack declared them, or the platform.
const declaredFacts = ({ nameColumn, fields }) =>
  copyPlainGraph({ ...(nameColumn === undefined ? {} : { nameColumn }), ...(fields ? { fields } : {}) });

function resetRemovedMappings(resultMappings, importedMappings, diagnostics) {
  for (const [name, mapping] of untrackedEntries(resultMappings)) {
    if (importedMappings[name] || mapping.userConfigured === true) continue;
    if (mapping.solutionRelationships) resultMappings[name] = withNamedRelationships(mapping);
    else if (Array.isArray(mapping.metadataSources)) {
      resultMappings[name] = {
        entitySet: standardTable(name)?.entitySet ?? pluralizeEntitySetName(name),
        entitySetSource: standardTable(name) ? 'dataverse-reference' : 'pluralized',
        idColumn: standardTable(name)?.primaryIdAttribute ?? name + 'id',
        idColumnSource: standardTable(name) ? 'dataverse-reference' : 'convention',
        relationships: {},
        inferred: true,
        entitySetInferred: !standardTable(name),
        idColumnInferred: !standardTable(name),
        ...(isNamedOnly(mapping) ? declaredFacts(mapping) : {}),
      };
      takeStatements(resultMappings[name], packStatements(mapping));
      resultMappings[name] = withStoredKey(resultMappings[name], mapping);
      diagnostics.push({
        code: 'SOLUTION_MAPPING_REMOVED',
        entity: name,
        message: 'The selected solution layers no longer define this table; its imported mapping was reset.',
      });
    }
  }
}

function applyWebApiFieldMetadata(mappings, schema, webApiTables, imported) {
  const apiTables = webApiTables ? new Set([...webApiTables].map((name) => String(name).toLowerCase())) : null;
  for (const [name, current] of untrackedEntries(mappings)) {
    if (current.userConfigured === true) continue;
    const table = schema?.tables[name];
    const ours = imported(current) || current.fieldMetadataSource === 'solution' || current.fieldMetadata === undefined;
    if (apiTables?.has(name) && table && ours) {
      const mapping = mappings[name];
      mapping.fieldMetadata = fieldsWithoutProvenance(schema, name);
      mapping.schemaComplete = table.schemaComplete === true;
      mapping.fieldMetadataSource = 'solution';
    } else if (current.fieldMetadataSource === 'solution') {
      const mapping = mappings[name];
      delete mapping.fieldMetadata;
      delete mapping.schemaComplete;
      delete mapping.fieldMetadataSource;
    }
  }
}

function applySolutionSeeds(result, metadata, previous, bindings, diagnostics) {
  const seeds = solutionSeedRows(metadata, bindings);
  const boundReferences = new Set(
    (bindings.connectionReferences ?? []).map((reference) => reference.logicalName.toLowerCase()),
  );
  for (const reference of metadata.connectionReferences ?? [])
    if (!boundReferences.has(reference.logicalName.toLowerCase()))
      diagnostics.push({
        code: 'SOLUTION_CONNREF_UNBOUND',
        severity: 'warning',
        logicalName: reference.logicalName,
        ...(reference.connectorId ? { connectorId: reference.connectorId } : {}),
        message:
          'The Solution declares this connection reference, but no deployment profile binds a ConnectionId. Its actions need a local connection; only a chat or mail action that just sends is captured in the outbox without one.',
      });
  if (seeds.connectionreference && !result.mappings.connectionreference)
    result.mappings.connectionreference = {
      entitySet: 'connectionreferences',
      idColumn: 'connectionreferenceid',
      inferred: true,
    };
  return mergeSeedRows(result, previous, seeds);
}

// Portal settings are bound before full state compilation (they can affect which Web API columns are mapped).
// Preview the same two environment tables on detached arrays, without publishing state or cloning business rows.
export function solutionEnvironmentState(state, metadata, environmentVariables, variableLayers) {
  const previous = state.simulator?.solutionData ?? {};
  const seeds = solutionSeedRows(
    { environmentVariables: metadata.environmentVariables },
    { environmentVariables, variableLayers },
  );
  const preview = {
    mappings: state.mappings ?? {},
    tables: {
      [ENV_DEFINITION]: [...(state.tables?.[ENV_DEFINITION] ?? [])],
      [ENV_VALUE]: [...(state.tables?.[ENV_VALUE] ?? [])],
    },
  };
  mergeSeedRows(preview, previous, seeds);
  return preview;
}

function mergeSeedRows(result, previous, seeds) {
  const seeded = {};
  for (const [entity, rows] of Object.entries(seeds)) {
    const key = result.mappings[entity]?.idColumn ?? entity + 'id';
    const table = (result.tables[entity] ??= []);
    const before = new Set((previous.seededRows?.[entity] ?? []).map(id));
    const current = new Set(rows.map((row) => id(row[key])));
    removeDepartedSeedRows(table, key, before, current);
    upsertSeedRows(table, rows, key, entity);
    seeded[entity] = [...current];
  }
  removeOldSeedRows(result, previous, seeds);
  return seeded;
}

function removeDepartedSeedRows(table, key, before, current) {
  for (let index = table.length - 1; index >= 0; index--) {
    const rowId = id(table[index]?.[key]);
    if (before.has(rowId) && !current.has(rowId)) table.splice(index, 1);
  }
}

// Solution rows replace their optional source fields on every refresh. A removed default must stop resolving,
// while ownership, version stamps and other Dataverse-managed columns survive.
const OPTIONAL_SEED_FIELDS = {
  [ENV_DEFINITION]: ['displayname', 'description', 'type', 'defaultvalue', 'isrequired', 'secretstore', 'valueschema'],
};

function refreshedSeedRow(previous, row, entity) {
  if (entity === CONNECTION_REFERENCE) return withKeptChanges(row, previous);
  const merged = { ...previous, ...row };
  for (const field of OPTIONAL_SEED_FIELDS[entity] ?? []) if (!Object.hasOwn(row, field)) delete merged[field];
  return merged;
}

function upsertSeedRows(table, rows, key, entity) {
  const positions = new Map();
  table.forEach((row, index) => {
    const value = id(row?.[key]);
    if (!positions.has(value)) positions.set(value, index);
  });
  for (const row of rows) {
    const rowId = id(row[key]),
      index = positions.get(rowId) ?? -1;
    if (index >= 0) table[index] = refreshedSeedRow(table[index], row, entity);
    else {
      positions.set(rowId, table.length);
      table.push(entity === CONNECTION_REFERENCE ? withKeptChanges(row) : row);
    }
  }
}

function removeOldSeedRows(result, previous, seeds) {
  for (const [entity, ids] of Object.entries(previous.seededRows ?? {}))
    if (!seeds[entity] && result.tables[entity]) {
      const key = result.mappings[entity]?.idColumn ?? entity + 'id';
      const stale = new Set(ids.map(id));
      result.tables[entity] = result.tables[entity].filter((row) => !stale.has(id(row?.[key])));
    }
}

function resolveImportedPermissions(permissions, metadata, result) {
  const byId = new Map(permissions.map((permission) => [id(permission.id), permission]));
  const resolved = new Set();
  resetImportedPermissions(permissions);
  for (let pass = 0; pass < permissions.length + 1; pass++) {
    let changed = false;
    for (const permission of permissions)
      if (resolveScopedPermission(permission, byId, metadata, result, resolved)) changed = true;
    if (!changed) break;
  }
  setUnresolvedPermissionReasons(permissions, byId, metadata);
  return resolved;
}

function resetImportedPermissions(permissions) {
  for (const permission of permissions) if (permission.enabled !== false) forgetClosing(permission);
  for (const permission of permissions)
    if (
      permission.imported &&
      !isSwitchedOff(permission) &&
      permission.userConfigured !== true &&
      SCOPED.has(permission.scope) &&
      permission.metadataSource
    ) {
      permission.enabled = false;
      permission.disabledReason = 'The currently selected solution metadata must resolve this permission relationship.';
      delete permission.field;
      delete permission.relationship;
      delete permission.identityRelationship;
      delete permission.metadataSource;
      if (permission.inheritedRoles) {
        permission.roles = [];
        delete permission.inheritedRoles;
      }
    }
}

function resolveScopedPermission(permission, byId, metadata, result, resolved) {
  if (!permission.imported || permission.userConfigured === true || !SCOPED.has(permission.scope)) return false;
  if (isSwitchedOff(permission)) return false;
  const rel = scopeRelationship(metadata.relationships, permission.relationshipName);
  if (!rel) return false;
  const above = byId.get(id(permission.parentPermissionId));
  const parent = permission.scope === 'parent' ? above : null;
  if (permission.scope === 'parent' && (!parent || parent.enabled === false)) return false;
  const target = parent?.entity ?? (permission.scope === 'account' ? 'account' : 'contact');
  const resolution = resolveScopedRelationship(rel, permission, target, result.mappings);
  if (!resolution) return false;
  applyPermissionResolution(permission, resolution, parent);
  // Every scope takes the web roles of the parent permission when it has none of its own.
  if (!permission.roles?.length && above?.enabled !== false && above?.roles?.length) {
    permission.roles = copyPlainGraph(above.roles);
    permission.inheritedRoles = true;
  }
  if (!permission.roles?.length) return false;
  if (permission.enabled !== false) {
    permission.metadataSource = rel.source;
    return false;
  }
  permission.enabled = true;
  forgetClosing(permission);
  resolved.add(permission.id);
  permission.metadataSource = rel.source;
  return true;
}

function applyPermissionResolution(permission, resolution, parent) {
  if (parent) permission.relationship = resolution.descriptor;
  else if (resolution.field) permission.field = resolution.field;
  else permission.identityRelationship = resolution.descriptor;
}

function setUnresolvedPermissionReasons(permissions, byId, metadata) {
  for (const permission of permissions)
    if (
      permission.imported &&
      permission.enabled === false &&
      permission.userConfigured !== true &&
      SCOPED.has(permission.scope) &&
      !isSwitchedOff(permission)
    )
      setUnresolvedPermissionReason(permission, byId, metadata);
}

function setUnresolvedPermissionReason(permission, byId, metadata) {
  const rel = scopeRelationship(metadata.relationships, permission.relationshipName);
  const parent = byId.get(id(permission.parentPermissionId));
  if (!rel)
    permission.disabledReason = permission.relationshipName
      ? `No selected solution layer or documented Dataverse relationship defines '${permission.relationshipName}'.`
      : 'The exported permission has no relationship name for its scope.';
  else if (permission.scope === 'parent' && !parent)
    permission.disabledReason =
      'The parent permission is not among the local permissions: it is inactive or missing in the portal export.';
  else if (permission.scope === 'parent' && parent.enabled === false)
    permission.disabledReason = 'The referenced parent permission is disabled or unresolved.';
  else if (!permission.roles?.length)
    permission.disabledReason =
      (parent
        ? `No web role is associated with this permission, nor is one available from its parent permission '${parent.name ?? parent.id}'; Power`
        : 'No web roles are associated with this root permission; Power') +
      ' Pages requires at least one web role for a table permission to take effect.';
  else
    permission.disabledReason = `Relationship '${rel.schemaName}' does not connect '${permission.entity}' to the required ${permission.scope === 'parent' ? 'parent permission table' : permission.scope} table.`;
}

// A preset saved from a state has the guesses for a table that the Solutions only name together with what a pack declared.
const isDeclared = (mapping) =>
  Boolean(mapping) &&
  (isNamedOnly(mapping)
    ? Boolean(mapping.nameColumn || mapping.fields)
    : mapping.inferred !== true && !mapping.metadataSources);
function withoutGuesses(mapping) {
  if (!isNamedOnly(mapping)) return mapping;
  const declared = { ...mapping };
  for (const key of ['metadataSources', 'inferred', 'entitySetInferred', 'idColumnInferred']) delete declared[key];
  return declared;
}

function presetMapping(declared, mapping) {
  if (isNamedOnly(mapping) && isDeclared(declared)) return withNamedRelationships(withoutGuesses(declared), mapping);
  const { fieldMetadata: _f, schemaComplete: _c, ...rest } = mapping; // NOSONAR: binding is excluded from the rest object or is a placeholder
  const result = {
    ...declared,
    ...copyPlainGraph(rest),
    relationships: { ...declared?.relationships, ...copyPlainGraph(rest.relationships) },
  };
  takeStatements(result, declared);
  return result;
}

// A saved preset that states another key or entity set stays as it is: it is refused when it is applied (presets.mjs).
const takesSolution = (declared, mapping) =>
  declared?.userConfigured !== true && !conflictsOf(presetStatements(declared), mapping).length;

function applyPresetMappings(presets, mappings) {
  for (const { mappings: declared } of Object.values(presets ?? {})) {
    if (!declared) continue;
    for (const [name, mapping] of Object.entries(declared))
      if (mapping?.solutionRelationships && !isNamedOnly(mappings[name]))
        declared[name] = withNamedRelationships(mapping);
    for (const [name, mapping] of Object.entries(mappings))
      if (takesSolution(declared[name], mapping)) declared[name] = presetMapping(declared[name], mapping);
  }
}
