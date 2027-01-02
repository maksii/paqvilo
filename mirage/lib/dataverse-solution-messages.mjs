// Solution component messages over the Web API: AddSolutionComponent, RemoveSolutionComponent and the dependency functions
// (RetrieveDependentComponents, RetrieveRequiredComponents, RetrieveDependenciesForDelete, RetrieveDependenciesForUninstall,
// RetrieveMissingDependencies). Registered by dataverse-solutions.mjs install.
// Also here: patches (CloneAsPatch, CloneAsSolution), upgrades (StageSolution, StageAndUpgrade[Async], DeleteAndPromote[Async]),
// UninstallSolutionAsync, async component adds, async export and DownloadSolutionExportData, RetrieveMissingComponents and the
// preferred solution. Registered by lifecycleOperations; they take the archive reader, importer and exporter as tools.
// Also here: the managed layers (RemoveActiveCustomization, RemoveActiveCustomizations, BulkRemoveActiveCustomizationsAsync) and
// RetrieveMissingDependenciesWithMetadata, registered by layerOperations and installSolutionMessages.
// The privileges these messages require, their refusal texts and codes, and the asyncoperation operationtype of their jobs are
// guesses unless a comment says otherwise: the platform documents few of them.
//
// Dependencies are derived from the store, not stored: a column depends on its table, a lookup on its target table and a
// picklist column on its global option set; a relationship depends on both tables and on its lookup column.
// Components are the same set the solution archive reads (entity, attribute, relationship, optionset) with the
// componenttype codes of the solutioncomponent table. Writes run in one isolated transaction.
import { randomUUID } from 'node:crypto';
import { registerInternalMessage } from './dataverse-addon-common.mjs';
import { DataError } from './data-error.mjs';
import { idsOf, stampMs, systemClock } from './runtime-clock.mjs';
import { contextUrl } from './dataverse-odata.mjs';
import { readMessageRecords } from './dataverse-message-context.mjs';
import { whenJobSettled } from './dataverse-async.mjs';
import { SECURITY_LAYERS, securityTableOf, uuidV5 } from './dataverse-security.mjs';
import { RECORD_COMPONENT_TYPE, SOLUTION_COMPONENT_TYPE } from './solution-component-types.mjs';
import { organizationRecord } from './organization-context.mjs';
import {
  requireMetadataPrivilege,
  addSolutionComponents,
  solutionRowOf,
  withViewTables,
  DEFAULT_SOLUTION,
  declaredSets,
  assertUnpatched,
  boundFields,
  choiceColumns,
  dropGlobalSet,
  dropRelationship,
  lastMetadataSeq,
  managedLayerId,
  layerStack,
  activeOnTop,
  inSource,
  projectManagedFlags,
  takeBackOptions,
} from './dataverse-metadata-relationships.mjs';
import { componentObjectId, dropColumn } from './dataverse-metadata-writes.mjs';
import { dropTable, replaceColumn, updateTable } from './dataverse-metadata-tables.mjs';
import { isPrimary, keptFromSource } from './managed-takeover.mjs';
import { removeSolutionAssetLayers, reassignSolutionAssetLayers } from './dataverse-solution-assets.mjs';
import { releaseCustomApiMessages } from './dataverse-plugin-registration.mjs';
import { isStateColumn } from './column-options.mjs';
import { isWholeTable, wholeTableOf } from './solution-whole-tables.mjs';
import { ownsChange } from './dataverse-transaction-context.mjs';
import { uninstalledSources } from './solution-schema.mjs';
import { standardTable } from './solution-standard.mjs';
import {
  payloadComponentsOf,
  PAYLOAD_COMPONENTS,
  managedSolutionIds,
  removeSolutionPayloads,
  reassignSolutionPayloads,
} from './dataverse-solution-components.mjs';

const lower = (value) => String(value ?? '').toLowerCase();
const DEPENDENCY_TYPE_INTERNAL = 1; // dependency table: "Solution Internal"
const DEP_NAMESPACE = '8a4e2d10-5c3b-4f7a-b9e1-0d6c2a7f4e95';
const SOLUTION_TABLES = new Set([
  'solution',
  'publisher',
  'importjob',
  'solutioncomponent',
  'solutioncomponentdefinition',
]);
const notFound = (message, code) => new DataError(message, 404, code);
const invalid = (message) => new DataError(message, 400, 'InvalidRequest');

// Every component the store holds, with its key, componenttype code and object id (a metadata component's MetadataId in the
// store's organization, componentObjectId).
function addMappingComponents(push, logical, mapping) {
  push({ kind: 'entity', logical, name: null });
  for (const name of Object.keys(mapping.fields ?? {}))
    if (name !== mapping.idColumn && !isStateColumn(mapping, name)) push({ kind: 'attribute', logical, name });
  for (const key of mapping.alternateKeys ?? [])
    if (!key.builtIn) push({ kind: 'key', logical, name: key.name, attributes: key.attributes });
  for (const [nav, rel] of Object.entries(mapping.relationships ?? {})) {
    if (rel.many !== false && !rel.intersect) continue; // a 1:N relationship is written once, from its referencing side
    const schemaName = rel.schemaName ?? (rel.intersect ? rel.intersect.entity : `${logical}_${nav}`);
    push({ kind: 'relationship', logical, name: schemaName, rel: { ...rel, nav } });
  }
}

// choices: the global choices the Solution sources and the standard catalogue declare (declaredSets). The state names only the
// ones that were changed or added to a solution.
export function componentsOf(state, organizationId = organizationRecord(state)?.organizationid, choices = []) {
  const out = [];
  const seen = new Set();
  const push = (entry) => {
    const key = `${entry.kind}|${lower(entry.logical)}|${lower(entry.name ?? '')}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      ...entry,
      key,
      id: entry.id ?? componentObjectId(entry, organizationId, state.mappings),
      type: entry.type ?? SOLUTION_COMPONENT_TYPE[entry.kind] ?? PAYLOAD_COMPONENTS[entry.kind],
    });
  };
  for (const [logical, mapping] of Object.entries(state.mappings ?? {})) {
    if (SOLUTION_TABLES.has(logical)) continue; // the solution service tables are not solution components
    addMappingComponents(push, logical, mapping);
  }
  const added = Object.values(state.dataverse?.solutionComponents ?? {})
    .flat()
    .filter((entry) => entry.kind === 'optionset')
    .map((entry) => entry.logical);
  for (const name of [...Object.keys(state.dataverse?.globalOptionSets ?? {}), ...added, ...choices])
    push({ kind: 'optionset', logical: name, name: null });
  for (const component of payloadComponentsOf(state)) push(component);
  return out;
}

// The dependency edges between components: { dependent, required }. Only edges whose ends both exist are kept.
function linkComponentDependencies(state, component, at, link) {
  if (component.kind === 'attribute') {
    const field = state.mappings[component.logical]?.fields?.[component.name] ?? {};
    link(component, at('entity', component.logical));
    if (field.dataverseType === 'lookup' && field.targets?.[0]) link(component, at('entity', field.targets[0]));
    if (field.globalOptionSet) link(component, at('optionset', field.globalOptionSet));
  } else if (component.kind === 'relationship') {
    link(component, at('entity', component.logical));
    link(component, at('entity', component.rel.entity));
    if (component.rel.from && !component.rel.intersect)
      link(component, at('attribute', component.logical, component.rel.from));
  } else if (component.kind === 'key') {
    link(component, at('entity', component.logical));
    for (const name of component.attributes ?? []) link(component, at('attribute', component.logical, name));
  } else if (component.entity) {
    link(component, at('entity', component.entity));
  }
}

function dependenciesOf(state, components = componentsOf(state)) {
  const byKey = new Map(components.map((c) => [c.key, c]));
  const at = (kind, logical, name = null) => byKey.get(`${kind}|${lower(logical)}|${lower(name ?? '')}`) ?? null;
  const edges = [];
  const link = (dependent, required) => {
    if (dependent && required && dependent !== required) edges.push({ dependent, required });
  };
  for (const component of components) linkComponentDependencies(state, component, at, link);
  return edges;
}

// A dependency row as the dependency table shows it.
function dependencyRow(edge) {
  const { dependent, required } = edge;
  return {
    dependencyid: uuidV5(DEP_NAMESPACE, `${dependent.id}|${required.id}`),
    dependencytype: DEPENDENCY_TYPE_INTERNAL,
    dependentcomponentobjectid: dependent.id,
    dependentcomponenttype: dependent.type,
    requiredcomponentobjectid: required.id,
    requiredcomponenttype: required.type,
  };
}

// A collection of dependency rows answers with the dependency entity set (recorded native operations-functions
// RetrieveMissingDependencies.success and RetrieveRequiredComponents.success), whatever the declared return type.
const collection = (ctx, rows) => ({
  status: 200,
  body: {
    '@odata.context': contextUrl(ctx.origin, ctx.version, 'dependencies'),
    value: rows.map(dependencyRow),
  },
});

// Every component the organization has, the declared global choices included.
const everyComponent = (api) =>
  componentsOf(
    api.store.state,
    undefined,
    [...declaredSets(api).values()].map((set) => set.name),
  );

const COMPONENT_TYPES = new Set([...Object.values(SOLUTION_COMPONENT_TYPE), ...Object.values(PAYLOAD_COMPONENTS)]);
// A component type the platform has no definition for (recorded native RetrieveDependenciesForDelete.absent, type 0).
const assertComponentType = (type) => {
  if (!COMPONENT_TYPES.has(Number(type)))
    throw new DataError(`No component definition exists for the component type ${type}.`, 400, 'InvalidRequest', {
      innerCode: '0x8004f019',
    });
};
// The dependency rows of a component the organization does not have are none (recorded native
// RetrieveDependentComponents.absent and RetrieveRequiredComponents.absent: 200, an empty collection).
const componentOrNone = (components, id, type) =>
  components.find((c) => c.id === lower(id) && c.type === Number(type)) ?? null;
const componentOf = (components, id, type) => {
  const found = components.find((c) => c.id === lower(id) && c.type === Number(type));
  if (!found) throw notFound(`The solution component ${id} of type ${type} does not exist.`, 'NotFound');
  return found;
};
// A component created as a record (a flow, web resource, form, role, plug-in step, ...) is one without an imported payload.
const RECORD_COMPONENTS = { ...PAYLOAD_COMPONENTS, ...RECORD_COMPONENT_TYPE };
function recordComponents(store, id, type) {
  const kind = Object.keys(RECORD_COMPONENTS).find((name) => RECORD_COMPONENTS[name] === Number(type));
  const idColumn = kind === 'systemform' ? 'formid' : `${kind}id`;
  if (!store.state.tables[kind]?.some((row) => lower(row[idColumn]) === lower(id))) return [];
  const name = lower(id);
  return [{ kind, logical: kind, name, id: name, type: Number(type), key: `${kind}|${kind}|${name}` }];
}
const requireText = (value, name) => {
  if (value === undefined || value === null || value === '') throw invalid(`${name} is required.`);
  return String(value);
};
// The component ids, types and names a solution contains, from its solutioncomponent rows.
const membersOf = (store, solutionid) =>
  store.state.tables.solutioncomponent?.filter((r) => lower(r.solutionid) === lower(solutionid)) ?? [];
/**
 * The members of the solutions of `state` with the columns, views and forms that a whole table stands for. A managed solution
 * holds the parts it brought (a layer, or it introduced them), an unmanaged one the parts that no managed solution brought.
 */
export function membersWithParts(state, components) {
  const rows = state.tables.solutioncomponent ?? [];
  const whole = rows.filter(isWholeTable);
  if (!whole.length) return rows;
  const managed = managedSolutionIds(state);
  const parts = partsByTable(state, components ?? componentsOf(state));
  const held = whole.flatMap(({ objectid, solutionid }) =>
    (parts.get(lower(objectid)) ?? [])
      .filter(({ owners }) => {
        if (owners.has(lower(solutionid))) return true;
        return !managed.has(lower(solutionid)) && ![...owners].some((owner) => managed.has(owner));
      })
      .map(({ component }) => ({ solutionid, objectid: component.id, componenttype: component.type })),
  );
  return [...rows, ...held];
}
// The columns, views and forms by the id of their table, each with the solutions that have a layer of it or introduced it.
function partsByTable({ dataverse }, components) {
  const tables = new Map(components.filter(({ kind }) => kind === 'entity').map((c) => [lower(c.logical), []]));
  for (const component of components) {
    const table = component.kind === 'attribute' ? component.logical : component.entity;
    if (!['attribute', 'savedquery', 'systemform'].includes(component.kind)) continue;
    const id = lower(component.id);
    const owners = [
      ...layerStack(dataverse?.managedLayers?.[id]).map((layer) => layer.solutionid),
      ...(dataverse?.solutionPayloads?.[id]?.layers ?? []).map((layer) => layer.solutionId),
      dataverse?.componentOrigin?.[id],
    ];
    tables.get(lower(table))?.push({ component, owners: new Set(owners.filter(Boolean).map(lower)) });
  }
  return new Map(
    components.filter(({ kind }) => kind === 'entity').map((c) => [lower(c.id), tables.get(lower(c.logical))]),
  );
}
function solutionOrThrow(store, uniquename) {
  const row = solutionRowOf(store, uniquename);
  if (!row) throw notFound(`Solution with UniqueName '${uniquename}' does not exist.`, 'NotFound');
  return row;
}
// Components a solution holds, as component records. The dependency messages refuse an unknown name in their own words.
function solutionComponents(store, components, uniquename) {
  const row = solutionRowOf(store, uniquename);
  if (!row) throw notFound(`The given solution unique name (${uniquename}) is not valid`, 'NotFound');
  const ids = heldBy(store, row.solutionid, components);
  return components.filter((c) => ids.has(c.id));
}
// The transitive closure of required components of a set of components (AddRequiredComponents).
function requiredClosure(edges, start) {
  const seen = new Map(start.map((c) => [c.key, c]));
  const queue = [...start];
  while (queue.length) {
    const current = queue.shift();
    for (const edge of edges) {
      if (edge.dependent.key !== current.key || seen.has(edge.required.key)) continue;
      seen.set(edge.required.key, edge.required);
      queue.push(edge.required);
    }
  }
  return [...seen.values()];
}

// ---- Patches, upgrades, staging, async export and the preferred solution
// A patch is a solution row whose parentsolutionid is its parent's id and whose uniquename is its own (<parent>_Patch_<id>). A holding
// solution (the upgrade staged by StageAndUpgrade) is named <uniquename>_Upgrade and is identified by the marker
// its import records.
// Membership is the solutioncomponent rows under each solution's own id, so a patch holds its own components.
// The upgrade and uninstall paths remove the definitions a removed managed solution introduced (planRemoval, applyRemoval).

const HOLDING_SUFFIX = '_Upgrade';
// asyncoperation.operationtype of the solution jobs; ImportSolutionAsync (203) is in dataverse-solutions.mjs.
const OPERATION_TYPE = { export: 202, deleteAndPromote: 207, uninstall: 208, stageAndUpgrade: 211 };
const VERSION_DEFAULT = '1.0.0.0'; // NOSONAR: version string or loopback address, not a network target
const tableOf = (store, name) => (store.state.tables[name] ??= []);
const rowsOf = (store, name) => store.state.tables[name] ?? [];
// A stored date, held across a small backward step of the wall clock (runtime-clock.mjs stampMs).
const stampOf = (api) => new Date(stampMs(api.store, api.clock ?? systemClock)).toISOString();
const removeWhere = (list, predicate) => {
  for (let i = list.length - 1; i >= 0; i--) if (predicate(list[i])) list.splice(i, 1);
};
const requireVersion = (value) => {
  const text = requireText(value, 'VersionNumber');
  if (!/^\d+(\.\d+){0,3}$/.test(text)) throw invalid(`VersionNumber ${text} is not a solution version.`);
  return text;
};
function versionParts(text) {
  const parts = String(text ?? VERSION_DEFAULT)
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  while (parts.length < 4) parts.push(0);
  return parts.slice(0, 4);
}
// major.minor.build.revision, compared numerically part by part.
function compareVersions(a, b) {
  const x = versionParts(a),
    y = versionParts(b);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// The base solution (not a patch) with a unique name.
function baseOrThrow(store, uniquename) {
  const row = rowsOf(store, 'solution').find(
    (s) => lower(s.uniquename) === lower(uniquename) && s.parentsolutionid == null,
  );
  if (!row) throw notFound(`Solution with UniqueName '${uniquename}' does not exist.`, 'NotFound');
  return row;
}
// The holding solution of a base solution. An import of a staged upgrade records the base's id against the holding
// solution's id (state.dataverse.holdingSolutions), so a solution is never taken for a holding solution by its name.
function holdingOf(store, uniquename) {
  const base = rowsOf(store, 'solution').find(
    (s) => lower(s.uniquename) === lower(uniquename) && s.parentsolutionid == null,
  );
  if (!base) return null;
  const holdingIds = store.state.dataverse?.holdingSolutions ?? {};
  return rowsOf(store, 'solution').find((s) => holdingIds[s.solutionid] === base.solutionid) ?? null;
}
// Upgrades apply only between managed solutions. Learn documents this message but no error code for it, so the 400
// and the InvalidRequest code are Mirage's own choice.
const MANAGED_UPGRADE_MESSAGE = 'The imported solution and the existing solution must both be managed for upgrade';
function requireManagedUpgrade(...managedFlags) {
  if (!managedFlags.every((flag) => flag === true)) throw new DataError(MANAGED_UPGRADE_MESSAGE, 400, 'InvalidRequest');
}
const patchesOf = (store, solutionid) =>
  rowsOf(store, 'solution').filter(
    (s) => s.parentsolutionid != null && lower(s.parentsolutionid) === lower(solutionid),
  );
const isDefaultSolution = (row) => lower(row.uniquename) === lower(DEFAULT_SOLUTION);

// The components a solution holds, as archive entries ({ kind, logical, name }), from its solutioncomponent rows. The export
// archive reads it (dataverse-solutions.mjs buildSolutionArchive), so a patch exports its own components.
export function entriesOfSolution(state, solutionid) {
  const byId = new Map(componentsOf(state).map((c) => [lower(c.id), c]));
  const out = [];
  for (const row of state.tables.solutioncomponent ?? []) {
    if (lower(row.solutionid) !== lower(solutionid)) continue;
    const component = byId.get(lower(row.objectid));
    if (component)
      out.push({
        kind: component.kind,
        logical: component.logical,
        name: component.name ?? null,
        behavior: row.rootcomponentbehavior,
      });
  }
  return out;
}

// solutioncomponent rows for a solution id (a patch or a holding solution as well as a base solution).
export function addMemberRows(store, solutionid, components) {
  const rows = tableOf(store, 'solutioncomponent');
  for (const component of components) {
    const objectid = lower(component.id);
    if (
      rows.some(
        (r) =>
          lower(r.solutionid) === lower(solutionid) &&
          lower(r.objectid) === objectid &&
          r.componenttype === component.type,
      )
    )
      continue;
    rows.push({
      solutioncomponentid: store.ids.uuid(),
      solutionid,
      objectid,
      componenttype: component.type,
      rootcomponentbehavior: 0,
      ismetadata: true,
    });
  }
}

const componentById = (components, id, logicalName) => {
  const wanted = lower(id);
  const found = components.find(
    (c) =>
      lower(c.id) === wanted &&
      (!logicalName || lower(c.logical) === lower(logicalName) || lower(c.name ?? '') === lower(logicalName)),
  );
  if (!found) throw notFound(`The solution component ${id} does not exist.`, 'NotFound');
  return found;
};

// The solution a component message writes to. SolutionId addresses a patch directly (assumed: native patch addressing is not
// documented); otherwise SolutionUniqueName names the base solution.
function targetOf(store, body) {
  if (body.SolutionId) {
    const row = rowsOf(store, 'solution').find((s) => lower(s.solutionid) === lower(body.SolutionId));
    if (!row) throw notFound(`Solution with Id ${body.SolutionId} does not exist.`, 'NotFound');
    return row;
  }
  const name = requireText(body.SolutionUniqueName, 'SolutionUniqueName');
  const patch = rowsOf(store, 'solution').find(
    (s) => s.parentsolutionid != null && lower(s.uniquename) === lower(name),
  );
  return patch ?? baseOrThrow(store, name);
}

// Preferred solution per user. usersettings has no preferred solution column in the standard tables, so the store keeps
// state.dataverse.preferredSolutions[systemuserid] = solutionid.
function callerKey(ctx) {
  const id = ctx.caller?.systemuserid;
  if (!id) throw new DataError('A preferred solution needs an authenticated caller.', 403, 'PrivilegeDenied');
  return lower(id);
}
// The platform's Common Data Services Default Solution, the preferred solution of a user who set none.
const CDS_DEFAULT_SOLUTION_ID = '00000001-0000-0000-0001-00000000009b';
// The publisher's columns as the preferred solution links them, in the order the service wrote them (live
// operations-functions GetPreferredSolution.empty); a column it did not write there follows in the table's order.
const PUBLISHER_LINK_ORDER = [
  'friendlyname',
  'organizationid',
  'modifiedby',
  'createdby',
  'customizationprefix',
  'modifiedon',
  'customizationoptionvalueprefix',
  'address1_addressid',
  'publisherid',
  'createdon',
  'isreadonly',
  'uniquename',
  'address2_addressid',
];
// A stored solution as GetPreferredSolution answers it: typed, its columns as a table read writes them without the null ones
// and the row version, then its publisher's columns that hold a value as publisher_x002e_<column>.
async function linkedSolution(api, ctx, stored) {
  const read = async (set, id) =>
    readMessageRecords(api, ctx, new URL(`${ctx.origin}/api/data/${ctx.version}/${set}(${id})`));
  const out = { '@odata.type': '#Microsoft.Dynamics.CRM.solution' };
  const row = await read(api.store.resolveMapping('solution').entitySet, stored.solutionid);
  for (const [name, value] of Object.entries(row ?? {}))
    if (value !== null && name !== 'versionnumber' && !name.startsWith('@odata.context')) out[name] = value;
  const publisherId = row?._publisherid_value;
  if (!publisherId || !api.store.state.tables.publisher?.some((p) => lower(p.publisherid) === lower(publisherId)))
    return out;
  const publisher = await read(api.store.resolveMapping('publisher').entitySet, publisherId);
  const columns = Object.entries(publisher ?? {})
    .filter(([name, value]) => value !== null && !name.includes('@') && name !== 'versionnumber')
    .map(([name, value]) => [/^_(\w+)_value$/.exec(name)?.[1] ?? name, value]);
  const rank = (name) => (PUBLISHER_LINK_ORDER.includes(name) ? PUBLISHER_LINK_ORDER.indexOf(name) : Infinity);
  for (const [name, value] of columns.toSorted(([a], [b]) => rank(a) - rank(b))) out[`publisher_x002e_${name}`] = value;
  return out;
}

const solutionEntity = (row) => ({
  solutionid: row.solutionid,
  uniquename: row.uniquename,
  friendlyname: row.friendlyname ?? row.uniquename,
  version: row.version ?? null,
  ismanaged: row.ismanaged === true,
});

// Components a staged zip brings that the store lacks: a relationship whose table is in neither the store nor the zip
// (MissingComponent). Only relationships are checked; lookup targets on columns are not read.
function missingOf(store, archive) {
  const known = (logical) =>
    store.state.mappings?.[logical] !== undefined ||
    archive.entities.some((e) => lower(e.logicalName) === lower(logical));
  const detail = (type, logical, schemaName, solution) => ({
    DisplayName: schemaName ?? logical,
    Id: componentObjectId(
      { kind: type === 10 ? 'relationship' : 'entity', logical, name: type === 10 ? schemaName : null },
      organizationRecord(store)?.organizationid,
      store.state.mappings,
    ),
    ParentDisplayName: null,
    ParentId: null,
    ParentSchemaName: null,
    SchemaName: schemaName ?? logical,
    Solution: solution ?? null,
    Type: type,
  });
  const out = [];
  for (const rel of archive.relationships) {
    const tables =
      rel.type === 'one-to-many' ? [rel.referencingEntity, rel.referencedEntity] : [rel.entity1, rel.entity2];
    const dependent = detail(10, tables[0], rel.schemaName, archive.solution.uniqueName);
    for (const table of tables) {
      if (!table || known(table)) continue;
      out.push({ DependentComponent: dependent, RequiredComponent: detail(1, table, table, null) });
    }
  }
  return out;
}

function stagingResults(store, archive) {
  const missing = missingOf(store, archive);
  const previous =
    rowsOf(store, 'solution').find(
      (s) => lower(s.uniquename) === lower(archive.solution.uniqueName) && s.parentsolutionid == null,
    ) ?? null;
  const publisher = archive.solution.publisher ?? {};
  return {
    MissingDependencies: missing.map((m) => ({
      CanResolveMissingDependency: false,
      DependentComponentDisplayName: m.DependentComponent.DisplayName,
      DependentComponentId: m.DependentComponent.Id,
      DependentComponentParentDisplayName: null,
      DependentComponentParentSchemaName: null,
      DependentComponentSchemaName: m.DependentComponent.SchemaName,
      DependentComponentType: String(m.DependentComponent.Type),
      RequiredComponentDisplayName: m.RequiredComponent.DisplayName,
      RequiredComponentId: m.RequiredComponent.Id,
      RequiredComponentParentDisplayName: null,
      RequiredComponentParentSchemaName: null,
      RequiredComponentSchemaName: m.RequiredComponent.SchemaName,
      RequiredComponentType: String(m.RequiredComponent.Type),
      RequiredSolutionName: null,
      MissingPackages: [],
    })),
    // SolutionComponentDetails member values are guesses (the names and type names are the zip's own; Attributes left empty)
    SolutionComponentsDetails: [
      ...archive.entities.map((e) => ({ ComponentName: e.logicalName, ComponentTypeName: 'entity', Attributes: [] })),
      ...archive.relationships.map((r) => ({
        ComponentName: r.schemaName,
        ComponentTypeName: 'relationship',
        Attributes: [],
      })),
      ...archive.optionSets.map((s) => ({ ComponentName: s.name, ComponentTypeName: 'optionset', Attributes: [] })),
    ],
    SolutionDetails: {
      HasPendingUpgrade: false,
      IsCabFile: false,
      IsManaged: archive.solution.managed === true,
      IsPatchSolution: false,
      IsPrerequisitesExport: false,
      PreviousIsManaged: previous ? previous.ismanaged === true : null,
      PreviousPatchSolutionsNames: [],
      PreviousPublisherFriendlyName: null,
      PreviousPublisherUniqueName: null,
      PreviousSolutionFriendlyName: previous?.friendlyname ?? null,
      PreviousSolutionUniqueName: previous?.uniquename ?? null,
      PreviousSolutionVersion: previous?.version ?? null,
      PublisherFriendlyName: publisher.friendlyName ?? null,
      PublisherUniqueName: publisher.uniqueName ?? null,
      SolutionDescription: archive.solution.description ?? null,
      SolutionFriendlyName: archive.solution.friendlyName ?? archive.solution.uniqueName,
      SolutionUniqueName: archive.solution.uniqueName,
      SolutionVersion: archive.solution.version,
    },
    SolutionValidationResults: [],
    StageSolutionStatus: 1, // Passed is returned whatever the missing dependencies (their native status is not known)
  };
}

// Patch and holding promotion. promotable checks both solutions exist; promote removes the base solution and its patches with
// their membership and the definitions they introduced (planRemoval, applyRemoval), then renames the holding solution to the
// base's unique name.
function promotable(store, uniquename) {
  const base = baseOrThrow(store, uniquename);
  const holding = holdingOf(store, uniquename);
  if (!holding)
    throw new DataError(
      `The ${uniquename} solution doesn’t have an upgrade that is ready to be applied.`,
      400,
      'InvalidRequest',
      { innerCode: '0x8004853B' },
    );
  requireManagedUpgrade(base.ismanaged, holding.ismanaged);
  return { base, holding };
}
// The objectids a solution holds (membersWithParts), lower-cased.
const heldBy = (store, solutionid, components) =>
  new Set(
    membersWithParts(store.state, components)
      .filter((r) => lower(r.solutionid) === lower(solutionid))
      .map((r) => lower(r.objectid)),
  );
// Metadata id of a table or column: the id the metadata reader gives it (dataverse-metadata.mjs metadataIdOf). Managed layers are keyed by it.

// The components a managed solution outside the removed ones, or keptIds, holds. An unmanaged one keeps none (recorded
// 2026-12-24, two runs: managed-takeover.mjs).
function heldOutside(store, members, removing, keptIds) {
  const managed = managedSolutionIds(store.state);
  const held = new Set(keptIds);
  for (const r of members)
    if (!removing.has(lower(r.solutionid)) && managed.has(lower(r.solutionid))) held.add(lower(r.objectid));
  return held;
}

// What the layers of the removed solutions are listed under: the id of a solution, or the name of a Solution source for the
// roles, profiles and masking rules of its files, which are read before the source has a row.
function layerOwners(store, removing) {
  const names = rowsOf(store, 'solution')
    .filter((s) => removing.has(lower(s.solutionid)))
    .map((s) => lower(s.uniquename));
  return new Set([...removing, ...names]);
}

// The plan for removing a set of solutions (uninstall deletes a managed solution's components; DeleteAndPromote deletes the
// base solution and its patches). A component is removed when a removed solution holds it, no other managed solution holds it
// (keptIds counts as holding), and the removed solutions introduced it or took it over (componentOrigin). A table's columns that
// no other managed solution holds go with it. A component another component depends on, and that stays, blocks the
// removal (0x8004F01D). Pure: the plan is checked before anything is written, so a blocked removal writes nothing.
// sourced(component) is true for what only the removed solutions' source files define (sourcedOnlyBy): it goes whoever holds it,
// as its definition leaves with those files.
function planRemoval(
  store,
  removing,
  keptIds = new Set(),
  sourced = () => false,
  components = componentsOf(store.state),
) {
  const members = membersWithParts(store.state, components);
  const held = heldOutside(store, members, removing, keptIds);
  const origin = store.state.dataverse?.componentOrigin ?? {};
  const byId = new Map(components.map((c) => [lower(c.id), c]));
  const removedIds = new Set();
  for (const r of members) {
    const id = lower(r.objectid);
    if (removing.has(lower(r.solutionid)) && !held.has(id) && removing.has(lower(origin[id] ?? ''))) removedIds.add(id);
  }
  for (const c of components) if (sourced(c)) removedIds.add(lower(c.id));
  const removedTables = new Set(
    [...removedIds]
      .map((id) => byId.get(id))
      .filter((c) => c?.kind === 'entity')
      .map((c) => lower(c.logical)),
  );
  for (const c of components)
    if (c.kind === 'attribute' && removedTables.has(lower(c.logical)) && !held.has(lower(c.id)))
      removedIds.add(lower(c.id));
  const blocking = dependenciesOf(store.state, components).filter(
    (e) => removedIds.has(lower(e.required.id)) && !removedIds.has(lower(e.dependent.id)),
  );
  if (blocking.length) throw dependenciesExist();
  return { removing, removedIds, byId, owners: layerOwners(store, removing) };
}
// Applies a plan inside the caller's transaction: membership first, then the definitions in dependency order (relationships,
// columns of the tables that stay, tables, option sets no column is bound to). The origins and managed layers of the removed
// components go too.
/* NOSONAR */ function removeComponentDefinitions(api, removed, dropping) {
  const { state } = api.store;
  for (const c of removed)
    if (c.kind === 'key' && state.mappings[c.logical])
      state.mappings[c.logical].alternateKeys = (state.mappings[c.logical].alternateKeys ?? []).filter(
        (key) => lower(key.name) !== lower(c.name),
      );
  for (const c of removed) if (c.kind === 'relationship') dropRelationship(api, c.name);
  for (const c of removed)
    if (c.kind === 'attribute' && !dropping.has(lower(c.logical)) && state.mappings[c.logical]?.fields?.[c.name])
      dropColumn(api, c.logical, c.name);
  for (const c of removed) if (c.kind === 'entity' && state.mappings[c.logical]) dropTable(api, c.logical);
  for (const c of removed)
    if (c.kind === 'optionset' && boundFields(api, c.logical).length === 0) dropGlobalSet(api, c.logical);
}

function applyRemoval(api, plan) {
  const { store } = api;
  const state = store.state;
  removeWhere(
    tableOf(store, 'solutioncomponent'),
    (r) => plan.removing.has(lower(r.solutionid)) || plan.removedIds.has(lower(r.objectid)),
  );
  removeWhere(tableOf(store, 'solution'), (s) => plan.removing.has(lower(s.solutionid)));
  dropHoldingMarkers(store, plan.removing);
  const removed = [...plan.removedIds].map((id) => plan.byId.get(id)).filter(Boolean);
  const dropping = new Set(removed.filter((c) => c.kind === 'entity').map((c) => lower(c.logical)));
  // The custom APIs this removal deletes take their messages and filters with them, unless a step still uses one.
  const apiNames = rowsOf(store, 'customapi')
    .filter((row) => plan.removedIds.has(lower(row.customapiid)))
    .map((row) => row.uniquename);
  // No layer has these rows any more: what was changed in them counts as a change of the source again.
  for (const { table, row } of removeSolutionPayloads(state, plan.removing)) store.noteRowChange(table, row, []);
  releaseCustomApiMessages(api, apiNames);
  removeSolutionAssetLayers(state, [...plan.removing]);
  removeComponentDefinitions(api, removed, dropping);
  const origin = state.dataverse?.componentOrigin ?? {};
  for (const id of plan.removedIds) delete origin[id];
  return { removed, security: popLayers(api, plan.owners, removed) };
}
// Removes the removed solutions' layers from every managed stack (uninstalling a managed solution lets the
// managed solution below it take effect; only that layer is removed). A removed
// component's stack goes with it. When the top changed and no unmanaged customization sits on top, the new top definition is
// restored into live metadata; an emptied stack leaves the remaining definition unmanaged. A Solution security role or field
// security profile (SECURITY_LAYERS kinds) gets the grants of the layer below unless it was changed after its last import
// (activeOnTop); its last layer removes the component, its grants and its user/team associations.
function popSecurityLayer(api, id, layer, kept, topChanged, layers) {
  const security = SECURITY_LAYERS[layer.kind];
  if (!security) return false;
  if (!kept.length) {
    security.remove(api.store, layer.logical);
    api.store.rowDeleted?.(securityTableOf(layer.kind), layer.logical); // it leaves every solution
    delete layers[id];
  } else if (topChanged && !layer.activeOnTop) {
    layer.applied = security.apply(api.store, layer.logical, kept.at(-1).body ?? []);
  }
  return true;
}

// Before the row of a managed solution is deleted: a role, profile or masking rule that another solution has a layer of stays, so
// its row no longer names the one that goes. The delete would take it along otherwise, with the users who hold it.
function keepLayeredSecurity(store, removing, owners) {
  for (const layer of Object.values(store.state.dataverse?.managedLayers ?? {})) {
    const row = SECURITY_LAYERS[layer.kind]?.row(store, layer.logical);
    if (!row || !removing.has(lower(row.solutionid?.id ?? row.solutionid))) continue;
    if (layerStack(layer).some((entry) => !owners.has(lower(entry.solutionid)))) row.solutionid = null;
  }
}

// A column of a Solution source that the managed solution took over: its data goes, and the source defines it again.
function emptySourceColumn(state, { logical, name }) {
  for (const row of state.tables?.[logical] ?? []) delete row[name];
  delete state.dataverse.customColumns?.[logical]?.[name];
}

function popOrdinaryLayer(api, id, layer, kept, topChanged, layers) {
  if (!kept.length) {
    delete layers[id];
    if (layer.empties) emptySourceColumn(api.store.state, layer);
    return;
  }
  if (topChanged && LAYER_KINDS.has(layer.kind) && restorable(api, layer) && !activeOnTop(api, layer))
    restoreLayer(api, null, layer);
}

// Answers how many roles, profiles, masking rules and masking columns went with their last layer.
function popLayers(api, owners, removed = []) {
  let security = 0;
  const state = api.store.state;
  const layers = state.dataverse?.managedLayers ?? {};
  const gone = new Set(removed.map((c) => managedLayerId(api, c.kind, c.logical, c.kind === 'entity' ? null : c.name)));
  for (const [id, layer] of Object.entries(layers)) {
    if (gone.has(id)) {
      delete layers[id];
      continue;
    }
    const stack = layerStack(layer);
    const kept = stack.filter((entry) => !owners.has(lower(entry.solutionid)));
    if (kept.length === stack.length) continue;
    const topChanged = kept.at(-1) !== stack.at(-1);
    layer.stack = kept;
    takeBackOptions(
      api,
      layer,
      stack.filter((entry) => !kept.includes(entry)),
    );
    if (popSecurityLayer(api, id, layer, kept, topChanged, layers)) {
      if (!kept.length) security += 1;
      continue;
    }
    popOrdinaryLayer(api, id, layer, kept, topChanged, layers);
  }
  projectManagedFlags(api);
  return security;
}
// The live definition a restore replaces exists: the column, or a table the metadata API owns (updateTable's guard). A system
// column has no definition to restore, only options (takeBackOptions).
function restorable(api, layer) {
  const mapping = api.store.state.mappings[layer.logical];
  if (!mapping || !layerStack(layer).at(-1).body) return false;
  return layer.kind === 'attribute'
    ? Object.hasOwn(mapping.fields ?? {}, layer.name)
    : mapping.dataverseMetadata?.createdByMetadataApi === true;
}
function promote(api, uniquename) {
  const { store } = api;
  const { base, holding } = promotable(store, uniquename);
  const removing = new Set([base, ...patchesOf(store, base.solutionid)].map((s) => lower(s.solutionid)));
  applyRemoval(api, planRemoval(store, removing, heldBy(store, holding.solutionid)));
  // Retained components now belong to the promoted managed layer. Keeping the
  // deleted base owner would strand their definitions on a later uninstall.
  const origin = store.state.dataverse?.componentOrigin ?? {};
  const held = heldBy(store, holding.solutionid);
  for (const id of held) if (removing.has(lower(origin[id]))) origin[id] = holding.solutionid;
  holding.uniquename = base.uniquename;
  holding.modifiedon = stampOf(api);
  delete store.state.dataverse.holdingSolutions[holding.solutionid];
  return holding.solutionid;
}

// Uninstall (UninstallSolutionAsync). Only a managed solution is uninstalled; its base and patches leave with the
// definitions they introduced (planRemoval). Plan first, so a blocked uninstall writes nothing.
const dependenciesExist = () =>
  new DataError('Solution dependencies exist, cannot uninstall.', 400, 'InvalidRequest', { innerCode: '0x8004F01D' });
function planUninstall(api, uniquename) {
  const { store } = api;
  const base = baseOrThrow(store, uniquename);
  if (base.ismanaged !== true)
    throw invalid(`Solution ${uniquename} is not managed; only a managed solution is uninstalled.`);
  return planSolutionRemoval(api, base);
}
function planSolutionRemoval(api, base) {
  const { store } = api;
  const removing = new Set([base, ...patchesOf(store, base.solutionid)].map((s) => lower(s.solutionid)));
  const source = sourcedOnlyBy(api, base.uniquename);
  return { ...planRemoval(store, removing, undefined, source?.component, everyComponent(api)), source };
}

// What only one Solution's source files define, for its uninstall: component(c) tells a table, its keys, columns and
// relationships and the global choices; columns are the custom columns it adds to tables that stay. Null for a Solution no source holds. A table is the
// Solution's when its files carry the primary key column: a file without it extends a table another Solution introduced.
function sourcedOnlyBy(api, uniquename) {
  const schema = typeof api.schema === 'function' ? api.schema() : api.schema;
  const name = lower(uniquename);
  const layers = schema?.layers ?? [];
  const own = layers.filter((layer) => lower(layer.solution) === name);
  if (!own.length) return null;
  const others = layers.filter((layer) => !own.includes(layer));
  const elsewhere = (item) =>
    (item.sources ?? [item.source]).some((file) => others.some((layer) => inSource(file, layer)));
  const ours = (item) =>
    Boolean(item) &&
    !elsewhere(item) &&
    (item.sources ?? [item.source]).some((file) => own.some((layer) => inSource(file, layer)));
  const { mappings } = api.store.state;
  const { isKept, isUnclaimed, isKeptChoice } = keptFromSource(
    api.store.state,
    own.flatMap((layer) => layer.rootComponents ?? []),
  );
  const introduced = Object.entries(schema.tables).filter(
    ([logical, table]) =>
      !standardTable(logical) && !isKept(logical) && ours(table.attributes[table.primaryIdAttribute]),
  );
  const choices = new Set(
    Object.keys(schema.optionSets ?? {}).filter((name) => ours(schema.optionSets[name]) && !isKeptChoice(name)),
  );
  // Another Solution source that builds on one of the tables or choices depends on it.
  const uses = (table) =>
    Object.values(table.attributes).some(
      (attribute) => choices.has(lower(attribute.optionSetName)) && elsewhere(attribute),
    );
  if (introduced.some(([, table]) => elsewhere(table)) || Object.values(schema.tables).some(uses))
    throw dependenciesExist();
  const tables = new Set(introduced.map(([logical]) => logical));
  const columns = Object.entries(schema.tables).flatMap(([logical, table]) =>
    tables.has(logical) || isUnclaimed(logical)
      ? []
      : Object.values(table.attributes)
          .filter(
            (attribute) => attribute.isCustomField && !isPrimary(mappings[logical], attribute.name) && ours(attribute),
          )
          .map((attribute) => [logical, attribute.name]),
  );
  const added = new Set(columns.map(([logical, column]) => `${logical}.${column}`));
  return {
    name,
    columns,
    component(c) {
      const logical = lower(c.logical);
      if (c.kind === 'attribute') return added.has(`${logical}.${lower(c.name)}`);
      if (c.kind === 'relationship') {
        const relationship = schema.relationships[lower(c.name)];
        return (
          tables.has(logical) ||
          (ours(relationship) && !isUnclaimed(logical)) ||
          (tables.has(lower(c.rel.entity)) && Boolean(relationship) && !elsewhere(relationship))
        );
      }
      if (c.kind === 'optionset') return choices.has(logical);
      return tables.has(logical) && ['entity', 'key'].includes(c.kind);
    },
  };
}

// Uninstalls a planned solution. Its source files stay on disk: they are named in the state, so that no later start reads them,
// and the host reads the remaining sources again once the uninstall has committed (rereadSources).
// Answers what the job says: how much was deleted, and which tables and columns with their data.
function uninstall(api, plan) {
  const { store } = api;
  const { removed, security } = applyRemoval(api, plan);
  keepSourceAway(store, plan);
  const count = removed.length + security;
  const tables = removed.filter(({ kind }) => kind === 'entity').map(({ logical }) => logical);
  const columns = removed
    .filter(({ kind, logical }) => kind === 'attribute' && !tables.includes(logical))
    .map(({ logical, name }) => `${logical}.${name}`);
  const data = Object.entries({ tables, columns })
    .filter(([, names]) => names.length)
    .map(([kind, names]) => `${kind} ${names.join(', ')}`);
  const message = `Components deleted: ${count}.`;
  return data.length ? `${message} Deleted with their data: ${data.join('; ')}.` : message;
}
function keepSourceAway(store, plan) {
  if (!plan.source) return;
  for (const [logical, column] of plan.source.columns)
    for (const row of store.state.tables?.[logical] ?? []) delete row[column];
  store.state.dataverse.uninstalledSources = [...new Set([...uninstalledSources(store.state), plan.source.name])];
}
// Awaited before the uninstall is answered as done, so that nothing the Solution defined is read after that. A $batch holds the
// change slot the host needs: there the sources are read after it.
async function rereadSources(api) {
  const read = (options) =>
    api.reloadSources(options).catch((error) => api.log(error, { code: 'SOURCE_RELOAD_FAILED' }));
  const later = () => void setImmediate(read);
  if (api.store.inTransaction()) api.store.onCommit(later);
  else if (ownsChange()) later();
  else await read({ settle: false });
}

// Staged upgrade (an import with HoldingSolution): the zip imports as the holding solution, and the base solution stays until
// DeleteAndPromote applies the upgrade; StageAndUpgrade does both. The holding solution carries the zip's own version.
// The id of an import's importjob row: a missing id gets a new one, and a given id must be a GUID that no import job has yet
// and that no request in flight holds. The duplicate-id message is Mirage's own; the native text is not documented.
const GUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The ids in flight, per store: a request reserves its id before its first await, and releases it once its importjob row
// is written or its import has failed.
const inFlightJobIds = new WeakMap();
const inFlightOf = (store) => {
  if (!inFlightJobIds.has(store)) inFlightJobIds.set(store, new Set());
  return inFlightJobIds.get(store);
};
export function reserveImportJobId(store, value) {
  const id = value === undefined || value === null || value === '' ? store.ids.uuid() : String(value);
  if (!GUID_TEXT.test(id)) throw invalid(`ImportJobId ${id} is not a GUID.`);
  const held = inFlightOf(store);
  if (held.has(lower(id)) || rowsOf(store, 'importjob').some((row) => lower(row.importjobid) === lower(id)))
    throw new DataError(`ImportJobId ${id} is already used by an import job.`, 400, 'InvalidRequest');
  held.add(lower(id));
  return id;
}
export function releaseImportJobId(store, id) {
  inFlightOf(store).delete(lower(id));
}
// Releases a job id once its asynchronous job has settled (completed, failed or cancelled, on any path). An unknown job
// settles by refusal, which releases the id too; the rejection is handled here, so it is never left unhandled.
function releaseJobIdWhenSettled(store, id, asyncId) {
  whenJobSettled(store, asyncId)
    .finally(() => releaseImportJobId(store, id))
    .catch(() => {});
}
// A holding marker lives while its holding solution and its base both do: removing either one removes the marker.
export function dropHoldingMarkers(store, removed) {
  const holdings = store.state.dataverse?.holdingSolutions ?? {};
  for (const [holdingId, baseId] of Object.entries(holdings))
    if (removed.has(lower(holdingId)) || removed.has(lower(baseId))) delete holdings[holdingId];
}
// holdingFor names the base solution the holding solution stages an upgrade of; its import records the marker
// that identifies it.
export const holdingArchive = (archive) => ({
  ...archive,
  holdingFor: archive.solution.uniqueName,
  solution: { ...archive.solution, uniqueName: archive.solution.uniqueName + HOLDING_SUFFIX },
});
// The checks a holding (staged upgrade) import must pass before it writes: the base solution exists, both it and
// the zip are managed, no upgrade is pending and the zip is a higher version than the base. Errors use the
// documented codes; their status is a guess.
export function baseMissingError(name) {
  return new DataError(
    `Cannot find the data for the previous version of the holding solution: [${name}].`,
    400,
    'InvalidRequest',
    { innerCode: '0x8004F083' },
  );
}
export function assertStageable(store, archive) {
  const name = archive.solution.uniqueName;
  const base = rowsOf(store, 'solution').find((s) => lower(s.uniquename) === lower(name) && s.parentsolutionid == null);
  if (!base) throw baseMissingError(name);
  requireManagedUpgrade(base.ismanaged, archive.solution.managed);
  if (holdingOf(store, name))
    throw new DataError(
      'This solution has a pending upgrade. Please complete the upgrade before proceeding',
      400,
      'InvalidRequest',
      { innerCode: '0x8004F086' },
    );
  // The holding name is taken by the pending upgrade (checked above) or by an ordinary solution, which is never adopted.
  const holdingName = `${name}${HOLDING_SUFFIX}`;
  if (rowsOf(store, 'solution').some((s) => lower(s.uniquename) === lower(holdingName)))
    throw new DataError(
      `The solution ${holdingName} already exists and cannot hold the upgrade of ${name}.`,
      400,
      'InvalidRequest',
    );
  if (compareVersions(archive.solution.version, base.version) <= 0)
    throw new DataError(
      'The import solution must have a higher version than the existing solution it is upgrading.',
      400,
      'InvalidRequest',
      { innerCode: '0x80048541' },
    );
}
const asyncResponse = (ctx, fragment, body) => ({
  status: 200,
  body: { '@odata.context': contextUrl(ctx.origin, ctx.version, fragment), ...body },
});

// Operations that need the archive reader and importer of dataverse-solutions.mjs, passed in as tools (no import cycle).
function lifecycleOperations(api, tools) {
  const { store } = api;
  const write = (fn) => api.change(() => store.transact(fn, { isolated: true }));
  // An upgrade that cannot be applied stays staged (Learn "Upgrade or update a solution").
  const stageAndUpgrade = async (archive, ctx, jobId) => {
    await tools.importArchive(holdingArchive(archive), {
      overwrite: ctx.body.OverwriteUnmanagedCustomizations === true,
      publishWorkflows: ctx.body.PublishWorkflows === true,
      jobId,
      origin: ctx.origin,
      version: ctx.version,
      caller: ctx.caller,
    });
    // The import is committed: only the promotion starts again when it had to wait for a row.
    let id;
    await store.startAgainAfterWait(() =>
      write(() => {
        id = promote(api, archive.solution.uniqueName);
      }),
    );
    return id;
  };
  const all = () => everyComponent(api);
  const edges = () => dependenciesOf(store.state, all());
  const ops = [];

  // Patches (CloneAsPatch) and roll-up (CloneAsSolution).
  ops.push(
    {
      name: 'CloneAsPatch',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['ParentSolutionUniqueName', 'Edm.String'],
          ['DisplayName', 'Edm.String'],
          ['VersionNumber', 'Edm.String'],
        ],
        response: [['SolutionId', 'Edm.Guid']],
      },
      async handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
        const body = ctx.body ?? {};
        const parent = baseOrThrow(store, requireText(body.ParentSolutionUniqueName, 'ParentSolutionUniqueName'));
        const displayName = requireText(body.DisplayName, 'DisplayName');
        const version = requireVersion(body.VersionNumber);
        if (parent.ismanaged === true)
          throw invalid(`Solution ${parent.uniquename} is managed; a patch is created from an unmanaged solution.`);
        const [major, minor] = versionParts(version),
          [parentMajor, parentMinor] = versionParts(parent.version);
        if (major !== parentMajor || minor !== parentMinor)
          throw invalid(`The patch version ${version} must have the same major.minor number as ${parent.version}.`);
        // A patch is higher than the parent and than every patch already made.
        const floor = patchesOf(store, parent.solutionid).reduce(
          (max, p) => (compareVersions(p.version, max) > 0 ? p.version : max),
          parent.version,
        );
        if (compareVersions(version, floor) <= 0)
          throw invalid(`The patch version ${version} must be higher than ${floor}.`);
        let id = null;
        await write(() => {
          const solutionid = store.ids.uuid();
          const row = {
            solutionid,
            uniquename: `${parent.uniquename}_Patch_${solutionid.slice(0, 8)}`,
            friendlyname: displayName,
            version,
            ismanaged: false,
            publisherid: parent.publisherid ?? null,
            description: `Patch for ${parent.uniquename}`,
            parentsolutionid: parent.solutionid,
            createdon: stampOf(api),
            modifiedon: stampOf(api),
          };
          tableOf(store, 'solution').push(row);
          id = row.solutionid;
        });
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.CloneAsPatchResponse', { SolutionId: id });
      },
    },
    {
      name: 'CloneAsSolution',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['ParentSolutionUniqueName', 'Edm.String'],
          ['DisplayName', 'Edm.String'],
          ['VersionNumber', 'Edm.String'],
        ],
        response: [['SolutionId', 'Edm.Guid']],
      },
      async handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
        const body = ctx.body ?? {};
        const parent = baseOrThrow(store, requireText(body.ParentSolutionUniqueName, 'ParentSolutionUniqueName'));
        const displayName = requireText(body.DisplayName, 'DisplayName');
        const version = requireVersion(body.VersionNumber);
        if (parent.ismanaged === true)
          throw invalid(`Solution ${parent.uniquename} is managed; only an unmanaged solution is cloned.`);
        const [a, b] = versionParts(version),
          [c, d] = versionParts(parent.version);
        if (!(a > c || (a === c && b > d)))
          throw invalid(
            `The solution version ${version} must have a higher major.minor number than ${parent.version}.`,
          );
        // The patches roll up into the base solution, which becomes the new version.
        await write(() => {
          const patchIds = new Set(patchesOf(store, parent.solutionid).map((p) => lower(p.solutionid)));
          const members = tableOf(store, 'solutioncomponent');
          const held = new Set(
            members
              .filter((r) => lower(r.solutionid) === lower(parent.solutionid))
              .map((r) => `${lower(r.objectid)}|${r.componenttype}`),
          );
          for (const r of members) {
            if (!patchIds.has(lower(r.solutionid))) continue;
            const key = `${lower(r.objectid)}|${r.componenttype}`;
            if (held.has(key)) continue; // a duplicate is dropped with its patch below
            r.solutionid = parent.solutionid;
            held.add(key);
          }
          removeWhere(members, (r) => patchIds.has(lower(r.solutionid)));
          reassignSolutionAssetLayers(store.state, [...patchIds], parent.solutionid);
          reassignSolutionPayloads(store.state, patchIds, parent.solutionid);
          removeWhere(tableOf(store, 'solution'), (s) => patchIds.has(lower(s.solutionid)));
          // The transaction works on its own copy: update the row as it is inside it, not the one read before it.
          const row = rowsOf(store, 'solution').find((s) => s.solutionid === parent.solutionid);
          Object.assign(row, { version, friendlyname: displayName, modifiedon: stampOf(api) });
        });
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.CloneAsSolutionResponse', { SolutionId: parent.solutionid });
      },
    },
    // Upgrade (StageAndUpgrade, StageAndUpgradeAsync, DeleteAndPromote, DeleteAndPromoteAsync).
    {
      name: 'StageAndUpgrade',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['OverwriteUnmanagedCustomizations', 'Edm.Boolean'],
          ['PublishWorkflows', 'Edm.Boolean'],
          ['CustomizationFile', 'Edm.Binary'],
          ['ImportJobId', 'Edm.Guid'],
        ],
        response: [['SolutionId', 'Edm.Guid']],
      },
      async handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
        const body = ctx.body ?? {};
        const archive = tools.readArchive(body.CustomizationFile, body.ComponentParameters);
        assertStageable(store, archive);
        const jobId = reserveImportJobId(store, body.ImportJobId);
        let SolutionId;
        try {
          SolutionId = await stageAndUpgrade(archive, ctx, jobId);
        } finally {
          releaseImportJobId(store, jobId);
        }
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.StageAndUpgradeResponse', { SolutionId });
      },
    },
    {
      name: 'StageAndUpgradeAsync',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['OverwriteUnmanagedCustomizations', 'Edm.Boolean'],
          ['PublishWorkflows', 'Edm.Boolean'],
          ['CustomizationFile', 'Edm.Binary'],
          ['ImportJobId', 'Edm.Guid'],
        ],
        response: [
          ['ImportJobKey', 'Edm.String'],
          ['AsyncOperationId', 'Edm.Guid'],
        ],
      },
      async handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
        const body = ctx.body ?? {};
        const archive = tools.readArchive(body.CustomizationFile, body.ComponentParameters);
        assertStageable(store, archive);
        // The importjob row is written by the job's run, so the id stays reserved until the job has settled (a job cancelled
        // before it runs settles without its run).
        const jobId = reserveImportJobId(store, body.ImportJobId);
        let asyncId;
        try {
          asyncId = await api.systemJob(
            {
              name: `Stage upgrade ${archive.solution.uniqueName}`,
              operationtype: OPERATION_TYPE.stageAndUpgrade,
              callerId: ctx.caller.systemuserid,
            },
            () => stageAndUpgrade(archive, ctx, jobId),
          );
        } catch (error) {
          releaseImportJobId(store, jobId);
          throw error;
        }
        releaseJobIdWhenSettled(store, jobId, asyncId);
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.StageAndUpgradeAsyncResponse', { AsyncOperationId: asyncId });
      },
    },
    {
      name: 'DeleteAndPromote',
      kind: 'action',
      binding: 'unbound',
      signature: { params: [['UniqueName', 'Edm.String']], response: [['SolutionId', 'Edm.Guid']] },
      async handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
        requireMetadataPrivilege(api, ctx, 'prvDeleteSolution', 'solution');
        const name = requireText(ctx.body?.UniqueName, 'UniqueName');
        promotable(store, name);
        let id = null;
        await write(() => {
          id = promote(api, name);
        });
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.DeleteAndPromoteResponse', { SolutionId: id });
      },
    },
    {
      name: 'DeleteAndPromoteAsync',
      kind: 'action',
      binding: 'unbound',
      signature: { params: [['UniqueName', 'Edm.String']], response: [['AsyncOperationId', 'Edm.Guid']] },
      async handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
        requireMetadataPrivilege(api, ctx, 'prvDeleteSolution', 'solution');
        const name = requireText(ctx.body?.UniqueName, 'UniqueName');
        promotable(store, name);
        const asyncId = await api.systemJob(
          {
            name: `Delete and promote ${name}`,
            operationtype: OPERATION_TYPE.deleteAndPromote,
            callerId: ctx.caller.systemuserid,
          },
          async () => {
            await write(() => promote(api, name));
          },
        );
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.DeleteAndPromoteAsyncResponse', {
          AsyncOperationId: asyncId,
        });
      },
    },
    // Uninstall (UninstallSolutionAsync). The supported job runs with operationtype 208.
    // The separate internal-only UninstallSolution declaration is registered at installation below.
    {
      name: 'UninstallSolutionAsync',
      kind: 'action',
      binding: 'unbound',
      signature: { params: [['SolutionUniqueName', 'Edm.String']], response: [['AsyncOperationId', 'Edm.Guid']] },
      async handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvDeleteSolution', 'solution');
        const name = requireText(ctx.body?.SolutionUniqueName, 'SolutionUniqueName');
        planUninstall(api, name);
        const asyncId = await api.systemJob(
          { name: `Uninstall ${name}`, operationtype: OPERATION_TYPE.uninstall, callerId: ctx.caller.systemuserid },
          async () => {
            const message = await write(() => uninstall(api, planUninstall(api, name)));
            await rereadSources(api);
            return message;
          },
        );
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.UninstallSolutionAsyncResponse', {
          AsyncOperationId: asyncId,
        });
      },
    },
    // Component membership, async (AddComponentToSolutionAsync, AddComponentsToSolutionAsync).
    {
      name: 'AddComponentToSolutionAsync',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['LogicalName', 'Edm.String'],
          ['Id', 'Edm.Guid'],
          ['SolutionUniqueName', 'Edm.String'],
          ['AddRequiredComponents', 'Edm.Boolean'],
        ],
        response: [['AsyncOperationId', 'Edm.Guid']],
      },
      async handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
        const body = ctx.body ?? {};
        const target = targetOf(store, body);
        assertUnpatched(store, target);
        const component = componentById(all(), requireText(body.Id, 'Id'), body.LogicalName);
        const chosen = body.AddRequiredComponents === true ? requiredClosure(edges(), [component]) : [component];
        const asyncId = await api.systemJob(
          { name: `Add component to ${target.uniquename}`, operationtype: null, callerId: ctx.caller.systemuserid },
          async () => {
            await write(() =>
              addSolutionComponents(api, target.uniquename, withViewTables(api, chosen), { defaultSolution: false }),
            );
          },
        );
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.AddComponentToSolutionAsyncResponse', {
          AsyncOperationId: asyncId,
        });
      },
    },
    {
      name: 'AddComponentsToSolutionAsync',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['SolutionComponentParameters', 'mscrm.AddComponentToSolutionParametersCollection'],
          ['SolutionUniqueName', 'Edm.String'],
          ['ContinueOnError', 'Edm.Boolean'],
        ],
        response: [['AsyncOperationId', 'Edm.Guid']],
      },
      async handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
        const body = ctx.body ?? {};
        const target = targetOf(store, body);
        assertUnpatched(store, target);
        const components = all();
        const picked = [];
        for (const item of body.SolutionComponentParameters?.ParameterCollection ?? []) {
          let component;
          try {
            component = componentById(components, requireText(item.Id, 'Id'), item.LogicalName);
          } catch (error) {
            if (body.ContinueOnError === true) continue; // ContinueOnError skips a component that fails
            throw error;
          }
          picked.push(...(item.AddRequiredComponents === true ? requiredClosure(edges(), [component]) : [component]));
        }
        const asyncId = await api.systemJob(
          { name: `Add components to ${target.uniquename}`, operationtype: null, callerId: ctx.caller.systemuserid },
          async () => {
            await write(() =>
              addSolutionComponents(api, target.uniquename, withViewTables(api, picked), { defaultSolution: false }),
            );
          },
        );
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.AddComponentsToSolutionAsyncResponse', {
          AsyncOperationId: asyncId,
        });
      },
    },
    // Async export and download (ExportSolutionAsync, DownloadSolutionExportData). The finished zip is kept per export job.
    {
      name: 'ExportSolutionAsync',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['SolutionName', 'Edm.String'],
          ['Managed', 'Edm.Boolean'],
        ],
        response: [
          ['AsyncOperationId', 'Edm.Guid'],
          ['ExportJobId', 'Edm.Guid'],
        ],
      },
      async handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvExportCustomization', 'solution');
        const name = requireText(ctx.body?.SolutionName, 'SolutionName');
        const row = solutionOrThrow(store, name);
        assertUnpatched(store, row);
        const managed = ctx.body?.Managed === true;
        const exportJobId = idsOf(api).uuid();
        const asyncId = await api.systemJob(
          { name: `Export ${name}`, operationtype: OPERATION_TYPE.export, callerId: ctx.caller.systemuserid },
          async () => {
            const zip = await tools.exportArchive(row, { managed });
            await write(() => {
              const state = store.state;
              let dataverse = state.dataverse;
              if (dataverse === null || dataverse === undefined) {
                dataverse = {};
                state.dataverse = dataverse;
              }
              let exportJobs = dataverse.exportJobs;
              if (exportJobs === null || exportJobs === undefined) {
                exportJobs = {};
                dataverse.exportJobs = exportJobs;
              }
              exportJobs[lower(exportJobId)] = {
                solutionName: row.uniquename,
                managed,
                file: zip.toString('base64'),
              };
            });
          },
        );
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.ExportSolutionAsyncResponse', {
          AsyncOperationId: asyncId,
          ExportJobId: exportJobId,
        });
      },
    },
    {
      name: 'DownloadSolutionExportData',
      kind: 'action',
      binding: 'unbound',
      signature: { params: [['ExportJobId', 'Edm.Guid']], response: [['ExportSolutionFile', 'Edm.Binary']] },
      handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvExportCustomization', 'solution');
        const id = requireText(ctx.body?.ExportJobId, 'ExportJobId');
        const job = store.state.dataverse?.exportJobs?.[lower(id)];
        // The platform keeps a finished export as an ExportSolutionUpload row (recorded native DownloadSolutionExportData.absent).
        if (!job) throw notFound(`Entity 'ExportSolutionUpload' With Id = ${id} Does Not Exist`, 'NotFound');
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.DownloadSolutionExportDataResponse', {
          ExportSolutionFile: job.file,
        });
      },
    },
    // Staging (StageSolution). Reads the zip and reports; nothing is written to the store.
    {
      name: 'StageSolution',
      kind: 'action',
      binding: 'unbound',
      csdl: STAGE_SOLUTION_CSDL,
      handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
        const archive = tools.readArchive(ctx.body?.CustomizationFile);
        const uploadId = ctx.body?.StageSolutionUploadId || randomUUID();
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.StageSolutionResponse', {
          StageSolutionResults: { ...stagingResults(store, archive), StageSolutionUploadId: uploadId },
        });
      },
    },
    {
      name: 'RetrieveMissingComponents',
      kind: 'function',
      binding: 'unbound',
      signature: {
        params: [['CustomizationFile', 'Edm.Binary']],
        response: [['MissingComponents', 'Collection(mscrm.MissingComponent)']],
      }, // the archive travels as an OData binary literal
      handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
        const archive = tools.readArchive(ctx.params?.CustomizationFile ?? ctx.body?.CustomizationFile);
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.RetrieveMissingComponentsResponse', {
          MissingComponents: missingOf(store, archive),
        });
      },
    },
    // Preferred solution (GetPreferredSolution, SetPreferredSolution, PreferredSolutionUsedBy). Default: the Common Data
    // Services Default Solution when the organization has it (live operations-functions GetPreferredSolution.empty), else the
    // Default solution.
    {
      name: 'GetPreferredSolution',
      kind: 'function',
      binding: 'unbound',
      signature: { returns: 'mscrm.crmbaseentity' },
      async handle(ctx) {
        const preferred = store.state.dataverse?.preferredSolutions?.[callerKey(ctx)];
        const solutions = rowsOf(store, 'solution');
        const stored =
          (preferred && solutions.find((s) => lower(s.solutionid) === lower(preferred))) ??
          solutions.find((s) => lower(s.solutionid) === CDS_DEFAULT_SOLUTION_ID);
        if (stored) return asyncResponse(ctx, 'solutions/$entity', await linkedSolution(api, ctx, stored));
        const row = solutions.find(isDefaultSolution) ?? {
          solutionid: null,
          uniquename: DEFAULT_SOLUTION,
          friendlyname: 'Default Solution',
          version: '1.0',
          ismanaged: false,
        };
        return asyncResponse(ctx, 'solutions/$entity', solutionEntity(row));
      },
    },
    {
      name: 'SetPreferredSolution',
      kind: 'action',
      binding: 'unbound',
      signature: { params: [['SolutionId', 'Edm.Guid']] },
      async handle(ctx) {
        const key = callerKey(ctx);
        const id = requireText(ctx.body?.SolutionId, 'SolutionId');
        const row = rowsOf(store, 'solution').find((s) => lower(s.solutionid) === lower(id));
        if (!row) throw notFound(`Solution with Id ${id} does not exist.`, 'NotFound');
        if (row.ismanaged === true)
          throw invalid(`Solution ${row.uniquename} is managed; the preferred solution is unmanaged.`);
        await write(() => {
          store.state.dataverse ??= {};
          store.state.dataverse.preferredSolutions ??= {};
          store.state.dataverse.preferredSolutions[key] = row.solutionid;
        });
        return undefined;
      },
    },
    {
      name: 'PreferredSolutionUsedBy',
      kind: 'function',
      binding: 'unbound',
      signature: {
        params: [['SolutionId', 'Edm.Guid']],
        response: [
          ['NumberOfAssociatedUsers', 'Edm.Int32'],
          ['PreferredSolutionDetails', 'mscrm.PreferredSolutionDetails'],
        ],
      },
      handle(ctx) {
        // Assumed: reading a solution needs prvReadSolution (the native privilege name is not confirmed).
        requireMetadataPrivilege(api, ctx, 'prvReadSolution', 'solution');
        const id = lower(requireText(ctx.params?.SolutionId, 'SolutionId'));
        const users = Object.entries(store.state.dataverse?.preferredSolutions ?? {})
          .filter(([, solution]) => lower(solution) === id)
          .map(([user]) => user);
        const AssociatedUsers = users.map((user) => {
          const row = rowsOf(store, 'systemuser').find((u) => lower(u.systemuserid) === user);
          return { FirstName: row?.firstname ?? null, LastName: row?.lastname ?? null, SystemUserId: user }; // the systemuser name columns are a guess
        });
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.PreferredSolutionUsedByResponse', {
          NumberOfAssociatedUsers: users.length,
          PreferredSolutionDetails: { AssociatedUsers },
        });
      },
    },
  );
  return ops;
}

// The complex and enum types the solution operations name in their responses and parameters, as the native CSDL declares them
// (StageSolutionResults, MissingComponent, PreferredSolutionDetails, DependencyMetadataCollection, the bulk remove
// parameters and AddComponentToSolutionParametersCollection). Declared once, by the StageSolution declaration below; the other
// operations name them by type.
const SOLUTION_TYPES_CSDL = `
<ComplexType Name="StageSolutionResults"><Property Name="StageSolutionUploadId" Type="Edm.Guid" /><Property Name="SolutionComponentsDetails" Type="Collection(mscrm.SolutionComponentDetails)" /><Property Name="SolutionDetails" Type="mscrm.SolutionDetails" /><Property Name="MissingDependencies" Type="Collection(mscrm.MissingDependency)" /><Property Name="StageSolutionStatus" Type="mscrm.StageSolutionStatus" /><Property Name="SolutionValidationResults" Type="Collection(mscrm.SolutionValidationResult)" /></ComplexType>
<ComplexType Name="MissingComponent"><Property Name="RequiredComponent" Type="mscrm.ComponentDetail" /><Property Name="DependentComponent" Type="mscrm.ComponentDetail" /></ComplexType>
<ComplexType Name="PreferredSolutionDetails"><Property Name="AssociatedUsers" Type="Collection(mscrm.UserName)" /></ComplexType>
<ComplexType Name="DependencyMetadataCollection"><Property Name="DependencyMetadataInfoCollection" Type="Collection(mscrm.DependencyMetadataInfo)" /></ComplexType>
<ComplexType Name="BulkRemoveActiveCustomizationsParameters"><Property Name="ContinueOnError" Type="Edm.Boolean" /><Property Name="SolutionComponentReferences" Type="Collection(mscrm.SolutionComponentReference)" /></ComplexType>
<ComplexType Name="AddComponentToSolutionParametersCollection"><Property Name="ParameterCollection" Type="Collection(mscrm.AddComponentToSolutionParameters)" /></ComplexType>
<ComplexType Name="SolutionComponentDetails"><Property Name="ComponentName" Type="Edm.String" Unicode="false" /><Property Name="Attributes" Type="mscrm.Collection_String_String" /><Property Name="ComponentTypeName" Type="Edm.String" Unicode="false" /><Property Name="IsPresentInOrg" Type="mscrm.PresentInOrg" /></ComplexType>
<ComplexType Name="SolutionDetails"><Property Name="SolutionUniqueName" Type="Edm.String" Unicode="false" /><Property Name="SolutionFriendlyName" Type="Edm.String" Unicode="false" /><Property Name="SolutionDescription" Type="Edm.String" Unicode="false" /><Property Name="PublisherUniqueName" Type="Edm.String" Unicode="false" /><Property Name="PublisherFriendlyName" Type="Edm.String" Unicode="false" /><Property Name="PreviousSolutionUniqueName" Type="Edm.String" Unicode="false" /><Property Name="PreviousSolutionFriendlyName" Type="Edm.String" Unicode="false" /><Property Name="PreviousPublisherUniqueName" Type="Edm.String" Unicode="false" /><Property Name="PreviousPublisherFriendlyName" Type="Edm.String" Unicode="false" /><Property Name="IsPatchSolution" Type="Edm.Boolean" /><Property Name="IsManaged" Type="Edm.Boolean" /><Property Name="PreviousIsManaged" Type="Edm.Boolean" /><Property Name="SolutionVersion" Type="Edm.String" Unicode="false" /><Property Name="PreviousSolutionVersion" Type="Edm.String" Unicode="false" /><Property Name="PreviousPatchSolutionsNames" Type="Collection(Edm.String)" Unicode="false" /><Property Name="IsPrerequisitesExport" Type="Edm.Boolean" /><Property Name="HasPendingUpgrade" Type="Edm.Boolean" /><Property Name="IsCabFile" Type="Edm.Boolean" /></ComplexType>
<ComplexType Name="MissingDependency"><Property Name="RequiredComponentSchemaName" Type="Edm.String" Unicode="false" /><Property Name="RequiredComponentDisplayName" Type="Edm.String" Unicode="false" /><Property Name="RequiredComponentParentSchemaName" Type="Edm.String" Unicode="false" /><Property Name="RequiredComponentParentDisplayName" Type="Edm.String" Unicode="false" /><Property Name="RequiredComponentId" Type="Edm.Guid" /><Property Name="RequiredSolutionName" Type="Edm.String" Unicode="false" /><Property Name="RequiredComponentType" Type="Edm.String" Unicode="false" /><Property Name="DependentComponentSchemaName" Type="Edm.String" Unicode="false" /><Property Name="DependentComponentDisplayName" Type="Edm.String" Unicode="false" /><Property Name="DependentComponentParentSchemaName" Type="Edm.String" Unicode="false" /><Property Name="DependentComponentParentDisplayName" Type="Edm.String" Unicode="false" /><Property Name="DependentComponentType" Type="Edm.String" Unicode="false" /><Property Name="DependentComponentId" Type="Edm.Guid" /><Property Name="MissingPackages" Type="Collection(mscrm.MissingPackage)" /><Property Name="CanResolveMissingDependency" Type="Edm.Boolean" /></ComplexType>
<EnumType Name="StageSolutionStatus"><Member Name="Failed" Value="0" /><Member Name="Passed" Value="1" /></EnumType>
<ComplexType Name="SolutionValidationResult"><Property Name="SolutionValidationResultType" Type="mscrm.SolutionValidationResultType" /><Property Name="Message" Type="Edm.String" Unicode="false" /><Property Name="ErrorCode" Type="Edm.Int32" /><Property Name="AdditionalInfo" Type="Edm.String" Unicode="false" /></ComplexType>
<ComplexType Name="ComponentDetail"><Property Name="Type" Type="Edm.Int32" /><Property Name="SchemaName" Type="Edm.String" Unicode="false" /><Property Name="DisplayName" Type="Edm.String" Unicode="false" /><Property Name="Id" Type="Edm.Guid" /><Property Name="ParentSchemaName" Type="Edm.String" Unicode="false" /><Property Name="ParentDisplayName" Type="Edm.String" Unicode="false" /><Property Name="ParentId" Type="Edm.Guid" /><Property Name="Solution" Type="Edm.String" Unicode="false" /></ComplexType>
<ComplexType Name="UserName"><Property Name="FirstName" Type="Edm.String" Unicode="false" /><Property Name="LastName" Type="Edm.String" Unicode="false" /><Property Name="SystemUserId" Type="Edm.Guid" /></ComplexType>
<ComplexType Name="DependencyMetadataInfo"><Property Name="requiredcomponentobjectid" Type="Edm.Guid" /><Property Name="requiredcomponentdisplayname" Type="Edm.String" Unicode="false" /><Property Name="requiredcomponenttype" Type="Edm.Int32" /><Property Name="requiredcomponentname" Type="Edm.String" Unicode="false" /><Property Name="requiredcomponenttypename" Type="Edm.String" Unicode="false" /><Property Name="requiredcomponentbasesolutionid" Type="Edm.Guid" /><Property Name="requiredcomponentbasesolutionname" Type="Edm.String" Unicode="false" /><Property Name="requiredcomponentbasesolutionuniquename" Type="Edm.String" Unicode="false" /><Property Name="requiredcomponentbasesolutionversion" Type="Edm.String" Unicode="false" /><Property Name="requiredcomponentparentid" Type="Edm.Guid" /><Property Name="requiredcomponentparentdisplayname" Type="Edm.String" Unicode="false" /><Property Name="dependentcomponentobjectid" Type="Edm.Guid" /><Property Name="dependentcomponentdisplayname" Type="Edm.String" Unicode="false" /><Property Name="dependentcomponenttype" Type="Edm.Int32" /><Property Name="dependentcomponentname" Type="Edm.String" Unicode="false" /><Property Name="dependentcomponenttypename" Type="Edm.String" Unicode="false" /><Property Name="dependentcomponentbasesolutionid" Type="Edm.Guid" /><Property Name="dependentcomponentbasesolutionname" Type="Edm.String" Unicode="false" /><Property Name="dependentcomponentbasesolutionuniquename" Type="Edm.String" Unicode="false" /><Property Name="dependentcomponentbasesolutionversion" Type="Edm.String" Unicode="false" /><Property Name="dependentcomponentparentid" Type="Edm.Guid" /><Property Name="dependentcomponentparentdisplayname" Type="Edm.String" Unicode="false" /><Property Name="dependencyid" Type="Edm.Guid" /><Property Name="dependencytype" Type="Edm.Int32" /><Property Name="dependencytypename" Type="Edm.String" Unicode="false" /><Property Name="isdependencyremovalenabled" Type="Edm.Boolean" /><Property Name="dependentcomponententitysetname" Type="Edm.String" Unicode="false" /><Property Name="dependentcomponententitylogicalname" Type="Edm.String" Unicode="false" /><Property Name="requiredcomponententitylogicalname" Type="Edm.String" Unicode="false" /></ComplexType>
<ComplexType Name="SolutionComponentReference"><Property Name="Id" Type="Edm.Guid" /><Property Name="LogicalName" Type="Edm.String" Unicode="false" /></ComplexType>
<ComplexType Name="AddComponentToSolutionParameters"><Property Name="AddRequiredComponents" Type="Edm.Boolean" /><Property Name="IncludeChildComponents" Type="Edm.Boolean" /><Property Name="IncludeEntityMetadata" Type="Edm.Boolean" /><Property Name="Id" Type="Edm.Guid" /><Property Name="LogicalName" Type="Edm.String" Unicode="false" /></ComplexType>
<ComplexType Name="Collection_String_String"><Property Name="Count" Type="Edm.Int32" /><Property Name="Keys" Type="Collection(Edm.String)" Nullable="false" Unicode="false" /><Property Name="Values" Type="Collection(Edm.String)" Nullable="false" Unicode="false" /></ComplexType>
<EnumType Name="PresentInOrg"><Member Name="False" Value="0" /><Member Name="True" Value="1" /><Member Name="Unknown" Value="2" /></EnumType>
<ComplexType Name="MissingPackage"><Property Name="AppName" Type="Edm.String" Unicode="false" /><Property Name="Version" Type="Edm.String" Unicode="false" /><Property Name="PackageName" Type="Edm.String" Unicode="false" /><Property Name="ResolutionAction" Type="mscrm.MissingPackageResolutionAction" /><Property Name="ResolutionActionValue" Type="Edm.String" Unicode="false" /><Property Name="IsFirstParty" Type="Edm.Boolean" /></ComplexType>
<EnumType Name="SolutionValidationResultType"><Member Name="Info" Value="0" /><Member Name="Warning" Value="1" /><Member Name="Error" Value="2" /></EnumType>
<EnumType Name="MissingPackageResolutionAction"><Member Name="Install" Value="0" /><Member Name="Update" Value="1" /><Member Name="Ignore" Value="2" /></EnumType>
`;
// StageSolution is the operation that declares the complex types above, so its declaration comes with them.
const STAGE_SOLUTION_CSDL = `${SOLUTION_TYPES_CSDL}
<ComplexType Name="StageSolutionResponse"><Property Name="StageSolutionResults" Type="mscrm.StageSolutionResults" /></ComplexType>
<Action Name="StageSolution"><Parameter Name="CustomizationFile" Type="Edm.Binary" Nullable="false" /><Parameter Name="StageSolutionUploadId" Type="Edm.Guid" /><ReturnType Type="mscrm.StageSolutionResponse" Nullable="false" /></Action>`;

// RetrieveMissingDependenciesWithMetadata: the DependencyMetadataInfo columns, with the documented component type names.
const TYPE_NAME = { entity: 'Entity', attribute: 'Attribute', relationship: 'Relationship', optionset: 'OptionSet' };
const entitySetOf = (store, logical) => store.state.mappings[logical]?.entitySet ?? null;
// One DependencyMetadataInfo: the required and the dependent component, each with its base solution (componentOrigin), and the
// dependency row that links them. The base solution is the managed solution that introduced the component, when one did.
function dependencyMetadataInfo(store, edge, baseOf) {
  const side = (c) => {
    const base = baseOf(c.id);
    return {
      objectid: c.id,
      displayname: c.name ?? c.logical,
      type: c.type,
      name: c.name ?? c.logical,
      typename: TYPE_NAME[c.kind],
      solutionid: base?.solutionid ?? null,
      solutionname: base?.friendlyname ?? null,
      solutionuniquename: base?.uniquename ?? null,
      solutionversion: base?.version ?? null,
      entitylogical: c.logical ?? null,
    };
  };
  const req = side(edge.required),
    dep = side(edge.dependent);
  return {
    requiredcomponentobjectid: req.objectid,
    requiredcomponentdisplayname: req.displayname,
    requiredcomponenttype: req.type,
    requiredcomponentname: req.name,
    requiredcomponenttypename: req.typename,
    requiredcomponentbasesolutionid: req.solutionid,
    requiredcomponentbasesolutionname: req.solutionname,
    requiredcomponentbasesolutionuniquename: req.solutionuniquename,
    requiredcomponentbasesolutionversion: req.solutionversion,
    requiredcomponentparentid: null,
    requiredcomponentparentdisplayname: null,
    dependentcomponentobjectid: dep.objectid,
    dependentcomponentdisplayname: dep.displayname,
    dependentcomponenttype: dep.type,
    dependentcomponentname: dep.name,
    dependentcomponenttypename: dep.typename,
    dependentcomponentbasesolutionid: dep.solutionid,
    dependentcomponentbasesolutionname: dep.solutionname,
    dependentcomponentbasesolutionuniquename: dep.solutionuniquename,
    dependentcomponentbasesolutionversion: dep.solutionversion,
    dependentcomponentparentid: null,
    dependentcomponentparentdisplayname: null,
    dependencyid: dependencyRow(edge).dependencyid,
    dependencytype: DEPENDENCY_TYPE_INTERNAL,
    dependencytypename: 'Solution Internal',
    isdependencyremovalenabled: false,
    dependentcomponententitysetname: entitySetOf(store, dep.entitylogical),
    dependentcomponententitylogicalname: dep.entitylogical,
    requiredcomponententitylogicalname: req.entitylogical,
  };
}

// Managed layers. A managed import pushes the managed definition of each table and column it brings
// onto the component's ordered stack (state.dataverse.managedLayers, keyed by metadata id; dataverse-solutions.mjs apply;
// keys and relationships get an ownership-only stack). The unmanaged customization on top is active when the import kept an
// existing definition, or when a metadata change came after the layer's last managed write. Removing the active customization
// restores the top managed definition. Only a table or a column has a restorable layer.
const LAYER_KINDS = new Set(['entity', 'attribute']);
function layerOf(api, kind, id) {
  const layer = api.store.state.dataverse?.managedLayers?.[lower(id)];
  if (!LAYER_KINDS.has(kind))
    throw new DataError(
      `RemoveActiveCustomizations is not supported for components of type ${kind}.`,
      400,
      'InvalidRequest',
      { innerCode: '0x8004F059' },
    ); // status is a guess
  if (layer?.kind !== kind || !layerStack(layer).at(-1)?.body)
    throw new DataError(
      `RemoveActiveCustomization is not supported for solution layer {'${id}'} because it is not Active layer.`,
      400,
      'InvalidRequest',
      { innerCode: '0x8004F076' },
    ); // status is a guess
  return layer;
}
// Restores the top managed definition, through the overwrite path of the import: a column is replaced, a table is updated in
// place. ctx is the request (null inside an uninstall or promote: no request URL is answered).
function restoreLayer(api, ctx, layer) {
  const c = { api, origin: ctx?.origin ?? '', version: ctx?.version ?? 'v9.2', headers: {}, caller: ctx?.caller };
  const key = `LogicalName='${layer.logical}'`;
  const body = layerStack(layer).at(-1).body;
  if (layer.kind === 'attribute') replaceColumn(c, key, layer.name, structuredClone(body));
  else updateTable(c, key, structuredClone(body));
  layer.activeOnTop = false;
  layer.seq = lastMetadataSeq(api);
}
// The removal the three operations share: false when nothing sits on top of the layer, otherwise the layer is restored (true).
function removeActive(api, ctx, kind, id) {
  const layer = layerOf(api, kind, id);
  if (!activeOnTop(api, layer)) return false;
  restoreLayer(api, ctx, layer);
  projectManagedFlags(api);
  return true;
}
// The layers of one component, bottom first, as msdyn_componentlayer rows: one per managed solution, then the Active
// (unmanaged) layer when a customization sits on top. Dataverse serves these through the msdyn_componentlayer
// virtual table; the function name, the row columns kept here and the msdyn_order numbering are this simulator's own.
function componentLayers(api, kind, id) {
  const layer = api.store.state.dataverse?.managedLayers?.[lower(id)];
  if (!layer || (kind && layer.kind !== kind)) return [];
  const solutions = rowsOf(api.store, 'solution');
  const nameOf = (solutionid) => solutions.find((s) => lower(s.solutionid) === lower(solutionid))?.uniquename ?? null;
  const row = (solution, version, order) => ({
    msdyn_componentid: lower(id),
    msdyn_solutioncomponentname: layer.kind,
    msdyn_name: layer.name ?? layer.logical,
    msdyn_solutionname: solution,
    msdyn_solutionversion: version,
    msdyn_order: order,
  });
  const rows = layerStack(layer).map((entry, index) => row(nameOf(entry.solutionid), entry.version ?? null, index + 1));
  if (rows.length && activeOnTop(api, layer)) rows.push(row('Active', null, rows.length + 1));
  return rows;
}

function layerOperations(api) {
  const { store } = api;
  const write = (fn) => api.change(() => store.transact(fn, { isolated: true }));
  const privilege = (ctx) => requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
  return [
    {
      name: 'RemoveActiveCustomization',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['LogicalName', 'Edm.String'],
          ['Id', 'Edm.Guid'],
        ],
        response: [['Success', 'Edm.Boolean']],
      },
      async handle(ctx) {
        privilege(ctx);
        const kind = lower(requireText(ctx.body?.LogicalName, 'LogicalName'));
        const id = requireText(ctx.body?.Id, 'Id');
        let Success = false;
        await write(() => {
          Success = removeActive(api, ctx, kind, id);
        });
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.RemoveActiveCustomizationResponse', { Success });
      },
    },
    {
      name: 'RemoveActiveCustomizations',
      kind: 'function',
      binding: 'unbound', // undocumented; the native declaration is a function
      signature: {
        params: [
          ['SolutionComponentName', 'Edm.String'],
          ['ComponentId', 'Edm.Guid'],
        ],
        response: [['Result', 'Edm.Boolean']],
      },
      async handle(ctx) {
        privilege(ctx);
        const kind = lower(requireText(ctx.params?.SolutionComponentName, 'SolutionComponentName'));
        const id = requireText(ctx.params?.ComponentId, 'ComponentId');
        let Result = false;
        await write(() => {
          Result = removeActive(api, ctx, kind, id);
        });
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.RemoveActiveCustomizationsResponse', { Result });
      },
    },
    {
      name: 'BulkRemoveActiveCustomizationsAsync',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [['BulkRemoveActiveCustomizationsParameters', 'mscrm.BulkRemoveActiveCustomizationsParameters']],
        response: [['AsyncOperationId', 'Edm.Guid']],
      },
      async handle(ctx) {
        privilege(ctx);
        const params = ctx.body?.BulkRemoveActiveCustomizationsParameters ?? ctx.body ?? {};
        const continueOnError = params.ContinueOnError === true;
        const references = (params.SolutionComponentReferences ?? []).map((ref) => ({
          kind: lower(requireText(ref.LogicalName, 'LogicalName')),
          id: requireText(ref.Id, 'Id'),
        }));
        // The references are checked when the request arrives; with ContinueOnError a failing reference is skipped in the job instead.
        if (!continueOnError) for (const ref of references) layerOf(api, ref.kind, ref.id);
        const asyncId = await api.systemJob(
          { name: 'Bulk remove active customizations', operationtype: null, callerId: ctx.caller.systemuserid },
          async () => {
            await write(() => {
              for (const ref of references) {
                try {
                  removeActive(api, ctx, ref.kind, ref.id);
                } catch (error) {
                  if (!continueOnError) throw error;
                }
              }
            });
          },
        );
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.BulkRemoveActiveCustomizationsAsyncResponse', {
          AsyncOperationId: asyncId,
        });
      },
    },
    {
      name: 'RetrieveComponentLayers',
      kind: 'function',
      binding: 'unbound', // simulator-only, see componentLayers
      signature: {
        params: [
          ['ComponentId', 'Edm.Guid'],
          ['SolutionComponentName', 'Edm.String'],
        ],
        response: [['Layers', 'Collection(mscrm.crmbaseentity)']],
      },
      async handle(ctx) {
        privilege(ctx);
        const id = requireText(ctx.params?.ComponentId, 'ComponentId').replace(/[{}']/g, '');
        const kind = ctx.params?.SolutionComponentName
          ? lower(String(ctx.params.SolutionComponentName).replaceAll("'", ''))
          : null;
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.RetrieveComponentLayersResponse', {
          Layers: componentLayers(api, kind, id),
        });
      },
    },
  ];
}

/** Deleting the row of a managed solution uninstalls it (Learn "Uninstall or delete a solution"). */
export function installSolutionDelete(api) {
  const uninstalls = new WeakMap();
  api.recordHooks.add('beforeWrite', (c, mapping, { operation, existing }) => {
    if (mapping.logicalName !== 'solution' || operation !== 'delete' || existing.ismanaged !== true) return;
    const plan = planSolutionRemoval(api, existing);
    uninstalls.set(c, plan);
    keepLayeredSecurity(api.store, plan.removing, plan.owners);
  });
  api.recordHooks.add('afterWrite', (c) => {
    if (uninstalls.has(c)) uninstall(api, uninstalls.get(c));
  });
  api.recordHooks.add('deleted', async (c) => {
    if (uninstalls.delete(c)) await rereadSources(api);
  });
}

export function installSolutionMessages(api, tools = {}) {
  const { store } = api;
  const all = () => everyComponent(api);
  const edges = () => dependenciesOf(store.state, all());
  const write = (fn) => api.change(() => store.transact(fn, { isolated: true }));

  const operations = [
    {
      name: 'UpdateSolutionComponent',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['ComponentId', 'Edm.Guid'],
          ['ComponentType', 'Edm.Int32'],
          ['SolutionUniqueName', 'Edm.String'],
          ['IncludedComponentSettingsValues', 'Collection(Edm.String)'],
        ],
      },
      async handle(ctx) {
        // The setting values are opaque platform strings; persist them per membership, without inventing their interpretation.
        requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
        const input = ctx.body ?? {};
        const solution = solutionOrThrow(store, requireText(input.SolutionUniqueName, 'SolutionUniqueName'));
        if (solution.ismanaged === true) throw invalid('Only components of an unmanaged solution can be updated.');
        assertUnpatched(store, solution);
        const component = componentOf(
          all(),
          requireText(input.ComponentId, 'ComponentId'),
          requireText(input.ComponentType, 'ComponentType'),
        );
        const membership = membersOf(store, solution.solutionid).find(
          (row) => lower(row.objectid) === lower(component.id) && Number(row.componenttype) === component.type,
        );
        if (!membership) throw notFound('The component does not belong to the specified solution.', 'NotFound');
        const settings = input.IncludedComponentSettingsValues;
        if (!Array.isArray(settings) || settings.some((value) => typeof value !== 'string'))
          throw invalid('IncludedComponentSettingsValues must be a collection of strings.');
        await write(() => {
          store.state.dataverse ??= {};
          store.state.dataverse.solutionComponentSettings ??= {};
          const values = store.state.dataverse.solutionComponentSettings;
          values[lower(membership.solutioncomponentid)] = [...settings];
        });
        return { status: 204 };
      },
    },
    {
      name: 'AddSolutionComponent',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['ComponentId', 'Edm.Guid'],
          ['ComponentType', 'Edm.Int32'],
          ['SolutionUniqueName', 'Edm.String'],
          ['AddRequiredComponents', 'Edm.Boolean'],
        ],
        response: [['id', 'Edm.Guid']],
      },
      async handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
        const body = ctx.body ?? {};
        const solution = requireText(body.SolutionUniqueName, 'SolutionUniqueName');
        const componentId = requireText(body.ComponentId, 'ComponentId');
        const type = requireText(body.ComponentType, 'ComponentType');
        const component = componentOf([...all(), ...recordComponents(store, componentId, type)], componentId, type);
        assertUnpatched(store, solutionOrThrow(store, solution));
        // Behavior 1: the table without its other parts (Learn "Solution Component", rootcomponentbehavior).
        const named = body.DoNotIncludeSubcomponents === true ? { ...component, behavior: 1 } : component;
        const chosen = body.AddRequiredComponents === true ? requiredClosure(edges(), [named]) : [named];
        let id = null;
        await write(() => {
          addSolutionComponents(api, solution, withViewTables(api, chosen), { defaultSolution: false });
          const row = solutionRowOf(store, solution);
          // A part of a whole table has no row: the answer names the row of the table (not recorded).
          const member =
            store.state.tables.solutioncomponent.find(
              (r) => lower(r.solutionid) === lower(row.solutionid) && lower(r.objectid) === lower(component.id),
            ) ?? wholeTableOf(store.state, api.settings.organizationId, row.solutionid, component);
          id = member?.solutioncomponentid ?? null;
          // Never a false success: a component that wrote no solutioncomponent row is refused and the write rolls back.
          if (id == null)
            throw invalid(
              `The solution component ${component.id} of type ${component.type} cannot be added to a solution.`,
            );
        });
        return {
          status: 200,
          body: {
            '@odata.context': contextUrl(
              ctx.origin,
              ctx.version,
              'Microsoft.Dynamics.CRM.AddSolutionComponentResponse',
            ),
            id,
          },
        };
      },
    },
    {
      name: 'RemoveSolutionComponent',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['SolutionComponent', 'mscrm.solutioncomponent'],
          ['ComponentType', 'Edm.Int32'],
          ['SolutionUniqueName', 'Edm.String'],
        ],
        response: [['id', 'Edm.Guid']],
      },
      async handle(ctx) {
        requireMetadataPrivilege(api, ctx, 'prvImportCustomization', 'solution');
        const body = ctx.body ?? {};
        const solution = requireText(body.SolutionUniqueName, 'SolutionUniqueName');
        const sc = body.SolutionComponent ?? {};
        const objectId = sc.objectid ?? sc.ObjectId ?? null;
        const componentId = lower(requireText(sc.solutioncomponentid ?? sc.objectid, 'SolutionComponent'));
        const type = Number(requireText(body.ComponentType, 'ComponentType'));
        const row = solutionOrThrow(store, solution);
        assertUnpatched(store, row);
        await write(() => {
          const rows = store.state.tables.solutioncomponent ?? [];
          const index = rows.findIndex(
            (r) =>
              lower(r.solutionid) === lower(row.solutionid) &&
              r.componenttype === type &&
              (lower(r.solutioncomponentid) === componentId ||
                lower(r.objectid) === componentId ||
                lower(r.objectid) === lower(objectId)),
          );
          if (index < 0) throw notFound(`The solution component does not exist in solution ${solution}.`, 'NotFound');
          rows.splice(index, 1);
        });
        return {
          status: 200,
          body: {
            '@odata.context': contextUrl(
              ctx.origin,
              ctx.version,
              'Microsoft.Dynamics.CRM.RemoveSolutionComponentResponse',
            ),
          },
        };
      },
    },
  ];

  // What depends on a component. The columns of a global choice count wherever they are defined.
  const dependents = (component) => {
    const found = edges().filter((e) => e.required.key === component.key);
    if (component.kind !== 'optionset') return found;
    const columns = choiceColumns(api, component.logical).map(([logical, name]) => ({
      id: componentObjectId(
        { kind: 'attribute', logical, name },
        api.settings.organizationId,
        api.store.state.mappings,
      ),
      type: SOLUTION_COMPONENT_TYPE.attribute,
    }));
    const listed = new Set(found.map((e) => lower(e.dependent.id)));
    return [
      ...found,
      ...columns.filter(({ id }) => !listed.has(lower(id))).map((dependent) => ({ dependent, required: component })),
    ];
  };

  // Dependency functions (RetrieveDependentComponents and siblings; each returns a collection of dependency rows).
  const functions = [
    {
      name: 'RetrieveDependentComponents',
      kind: 'function',
      binding: 'unbound',
      signature: {
        params: [
          ['ObjectId', 'Edm.Guid'],
          ['ComponentType', 'Edm.Int32'],
        ],
        returns: 'Collection(mscrm.dependency)',
      },
      handle(ctx) {
        const component = componentOrNone(
          all(),
          requireText(ctx.params?.ObjectId, 'ObjectId'),
          requireText(ctx.params?.ComponentType, 'ComponentType'),
        );
        return collection(ctx, component ? dependents(component) : []);
      },
    },
    {
      name: 'RetrieveRequiredComponents',
      kind: 'function',
      binding: 'unbound',
      signature: {
        params: [
          ['ObjectId', 'Edm.Guid'],
          ['ComponentType', 'Edm.Int32'],
        ],
        returns: 'Collection(mscrm.crmbaseentity)',
      }, // parameters assumed to match RetrieveDependentComponents
      handle(ctx) {
        const component = componentOrNone(
          all(),
          requireText(ctx.params?.ObjectId, 'ObjectId'),
          requireText(ctx.params?.ComponentType, 'ComponentType'),
        );
        return collection(ctx, component ? edges().filter((e) => e.dependent.key === component.key) : []);
      },
    },
    {
      name: 'RetrieveDependenciesForDelete',
      kind: 'function',
      binding: 'unbound',
      signature: {
        params: [
          ['ObjectId', 'Edm.Guid'],
          ['ComponentType', 'Edm.Int32'],
        ],
        returns: 'Collection(mscrm.dependency)',
      }, // the components that depend on the component; contract assumed
      handle(ctx) {
        assertComponentType(requireText(ctx.params?.ComponentType, 'ComponentType'));
        const component = componentOf(
          all(),
          requireText(ctx.params?.ObjectId, 'ObjectId'),
          requireText(ctx.params?.ComponentType, 'ComponentType'),
        );
        return collection(ctx, dependents(component));
      },
    },
    {
      name: 'RetrieveDependenciesForUninstall',
      kind: 'function',
      binding: 'unbound',
      signature: { params: [['SolutionUniqueName', 'Edm.String']], returns: 'Collection(mscrm.dependency)' }, // contract assumed
      handle(ctx) {
        const solution = requireText(ctx.params?.SolutionUniqueName, 'SolutionUniqueName');
        const components = all();
        const inside = new Set(solutionComponents(store, components, solution).map((c) => c.key));
        return collection(
          ctx,
          edges().filter((e) => inside.has(e.required.key) && !inside.has(e.dependent.key)),
        );
      },
    },
    {
      name: 'RetrieveMissingDependencies',
      kind: 'function',
      binding: 'unbound',
      signature: { params: [['SolutionUniqueName', 'Edm.String']], returns: 'Collection(mscrm.crmbaseentity)' }, // contract assumed
      handle(ctx) {
        const solution = requireText(ctx.params?.SolutionUniqueName, 'SolutionUniqueName');
        const components = all();
        const inside = new Set(solutionComponents(store, components, solution).map((c) => c.key));
        return collection(
          ctx,
          edges().filter((e) => inside.has(e.dependent.key) && !inside.has(e.required.key)),
        );
      },
    },
    {
      name: 'RetrieveMissingDependenciesWithMetadata',
      kind: 'function',
      binding: 'unbound', // undocumented; the contract is the native CSDL
      signature: {
        params: [
          ['SolutionUniqueName', 'Edm.String'],
          ['SkipManagedDependencies', 'Edm.Boolean'],
        ],
        response: [['DependencyMetadataCollection', 'mscrm.DependencyMetadataCollection']],
      },
      handle(ctx) {
        const solution = requireText(ctx.params?.SolutionUniqueName, 'SolutionUniqueName');
        const skipManaged =
          ctx.params?.SkipManagedDependencies === true || lower(ctx.params?.SkipManagedDependencies) === 'true';
        const components = all();
        const inside = new Set(solutionComponents(store, components, solution).map((c) => c.key));
        // The base solution of a component: the solution that introduced it (componentOrigin), by its id.
        const origin = store.state.dataverse?.componentOrigin ?? {};
        const baseOf = (id) =>
          rowsOf(store, 'solution').find((s) => lower(s.solutionid) === lower(origin[lower(id)] ?? '')) ?? null;
        const found = edges()
          .filter((e) => inside.has(e.dependent.key) && !inside.has(e.required.key))
          .filter((e) => !(skipManaged && baseOf(e.required.id)?.ismanaged === true));
        return asyncResponse(ctx, 'Microsoft.Dynamics.CRM.RetrieveMissingDependenciesWithMetadataResponse', {
          DependencyMetadataCollection: {
            DependencyMetadataInfoCollection: found.map((e) => dependencyMetadataInfo(store, e, baseOf)),
          },
        });
      },
    },
  ];
  for (const op of [...operations, ...functions, ...lifecycleOperations(api, tools), ...layerOperations(api)])
    api.registry.register(op);
  // The synchronous action is internal-only. Its native signature stays visible through the shared internal-message
  // fallback and an explicit project override; no public synchronous semantics are invented.
  // https://learn.microsoft.com/en-us/power-apps/developer/data-platform/webapi/reference/uninstallsolution
  registerInternalMessage(api, {
    name: 'UninstallSolution',
    kind: 'action',
    binding: 'unbound',
    signature: { params: [['SolutionUniqueName', 'Edm.String']] },
  });
}

export { managedLayerId as metadataIdOf } from './dataverse-metadata-relationships.mjs';
