// Metadata writes for the simulated Dataverse Web API: 1:N and N:N relationships, customer and polymorphic lookups,
// global option sets and the option actions. Each write checks its privilege, validates, then mutates inside one
// store transaction under api.change. metadataWriteRoutes(api) feeds api.addRoute; metadataWriteOperations(api) feeds
// the operation registry. Metadata ids match dataverse-metadata.mjs (uuidV5 over the organization).
// Refusal messages, status codes and parameter rules without a documented native form are guesses.
//
// Canonical choice storage (dataverse-metadata.mjs reads this shape):
//   global set:   state.dataverse.globalOptionSets[name] = { name, type: "picklist", displayLabels: { <lcid>: text },
//                 descriptionLabels: { <lcid>: text }, options: [{ value, label, labels: { <lcid>: text }, descriptionLabels, color }] }
//   local column: fields[attr].columnMetadata.optionSet = { options: [{ value, label, labels, descriptionLabels, color }] }
//   global bind:  fields[attr].globalOptionSet = name and fields[attr].columnMetadata.optionSet = { isGlobal: true, name }
//   status/state: fields[attr].statuses / fields[attr].states (unchanged)
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DataError } from './data-error.mjs';
import { contextUrl, entityUrl } from './dataverse-odata.mjs';
import { grantTablePrivileges, privilegeDeniedError, revokeTablePrivileges } from './dataverse-security.mjs';
import { customIntersectSetName, pluralizeEntitySetName } from './solution-standard.mjs';
import { activityRelationshipTemplates, relationshipsOf, standardGlobalOptionSets } from './dataverse-standard.mjs';
import { assertElasticManyToMany, assertElasticOneToMany, isElastic, partitionColumnOf } from './dataverse-elastic.mjs';
import { metadataComponentId } from './dataverse-metadata.mjs';
import { cascadeAction } from './relationship-cascade.mjs';
import { OPTION_LIST, applyStateDefaults, copyOptions, withEditedOptions } from './column-options.mjs';
import { pickLabel } from './solution-xml.mjs';
import { SCHEMA_NAME, attributeExists, dropColumn, schemaNameError } from './dataverse-metadata-tables.mjs';
import { metadataIdAsName, missingDefinition } from './dataverse-metadata-paths.mjs';
import { resyncMessageFilters } from './dataverse-plugin-registration.mjs';
import {
  APP_SETTING_TYPE,
  RECORD_COMPONENT_TYPE,
  SOLUTION_COMPONENT_TYPE,
  FORM_TYPE,
  VIEW_TYPE,
} from './solution-component-types.mjs';
import { uuidV5 } from './uuid-v5.mjs';

const ROUTE = /^\/api\/data\/v[\d.]+\/(RelationshipDefinitions|GlobalOptionSetDefinitions)(?:\(([^()]*)\))?\/?$/i;
const FIRST_VALUE = 100000000; // option values start from a publisher prefix base; the base is not modelled
const LCID = 1033; // assumed language code for labels without a LanguageCode

const lower = (value) => String(value ?? '').toLowerCase();
const bad = (message) => new DataError(message, 400, 'InvalidRequest');
const missing = (what) => new DataError(`${what} does not exist.`, 404, 'NotFound');
const notFound = (message) => new DataError(message, 404, 'NotFound', { innerCode: '0x80040217' });
const orgId = (api) => api.settings.organizationId;
// Every metadata id is the reader's MetadataId (dataverse-metadata.mjs metadataComponentId).
const relationshipId = (api, schemaName) => metadataComponentId(orgId(api), 'relationship', schemaName);
const attributeId = (api, logical, name) =>
  metadataComponentId(orgId(api), 'attribute', logical, name, api.store.state.mappings);
const globalId = (api, name) => metadataComponentId(orgId(api), 'optionset', name);
const mappings = (api) => api.store.state.mappings;
const globalSets = (api) => {
  const dv = (api.store.state.dataverse ??= {});
  let sets = dv.globalOptionSets;
  if (sets == null) {
    sets = {};
    dv.globalOptionSets = sets;
  }
  return sets;
};

function requiredText(value, name) {
  if (value == null || String(value).trim() === '') throw bad(`${name} is required.`);
  return String(value).trim();
}

// Appends one entry to state.dataverse.metadataLog, the change log the metadata reader consumes. Call it inside the
// write's transaction, so a failed write logs nothing. logical is the table (or the option set name for a global set).
export function logMetadataChange(api, op, kind, logical, name = null) {
  const state = api.store.state;
  let dataverse = state.dataverse;
  if (dataverse == null) {
    dataverse = {};
    state.dataverse = dataverse;
  }
  let log = dataverse.metadataLog;
  if (log == null) {
    log = [];
    dataverse.metadataLog = log;
  }
  const at = new Date(api.clock?.() ?? Date.now()).toISOString();
  log.push({ seq: (log.at(-1)?.seq ?? 0) + 1, at, op, kind, logical, name });
  if (op === 'delete') leaveSolutions(api, [{ kind, logical, name }]);
}

// Deleted components leave the solutions they were in.
export function leaveSolutions(api, entries) {
  const { tables, dataverse } = api.store.state;
  const gone = new Set(entries.map((entry) => componentObjectId(entry, orgId(api), mappings(api))));
  const members = dataverse?.solutionComponents ?? {};
  for (const [solution, list] of Object.entries(members))
    members[solution] = list.filter(
      (item) =>
        SOLUTION_COMPONENT_TYPE[item.kind] === undefined ||
        !gone.has(componentObjectId(item, orgId(api), mappings(api))),
    );
  const rows = tables?.solutioncomponent ?? [];
  for (let at = rows.length - 1; at >= 0; at -= 1) if (gone.has(lower(rows[at].objectid))) rows.splice(at, 1);
}

// Managed layer stacks. state.dataverse.managedLayers is keyed by the component's
// metadata id (managedLayerId, the id the metadata reader gives it) and holds { kind, logical, name, stack, activeOnTop, seq }:
// stack is the ordered managed layers [{ solutionid, version, body, seq }], the last entry on top. A non-empty stack makes the
// component managed (managedOwner); dataverse-solutions.mjs pushes on a managed import and dataverse-solution-messages.mjs pops on
// uninstall and promote. A record in the legacy single-layer shape ({ body, solutionid }) reads as a one-entry stack.
export const managedLayerId = (api, kind, logical, name = null) =>
  metadataComponentId(orgId(api), kind, logical, name, api.store.state.mappings);
export function layerStack(layer) {
  if (!layer) return [];
  if (!Array.isArray(layer.stack)) {
    layer.stack =
      layer.body !== undefined
        ? [{ solutionid: layer.solutionid ?? null, version: null, body: layer.body, seq: layer.seq ?? 0 }]
        : [];
    delete layer.body;
    delete layer.solutionid;
  }
  return layer.stack;
}
export const managedLayerOf = (api, kind, logical, name = null) =>
  api.store.state.dataverse?.managedLayers?.[managedLayerId(api, kind, logical, name)] ?? null;
/** The solution id of the top managed layer of a component, or null when no managed solution holds a layer of it. */
function managedOwner(api, kind, logical, name = null) {
  return layerStack(managedLayerOf(api, kind, logical, name)).at(-1)?.solutionid ?? null;
}
// A managed component may be deleted only by the uninstall or upgrade that owns its layer.
export function assertNotManaged(api, kind, logical, name, label) {
  const owner = managedOwner(api, kind, logical, name);
  if (!owner) return;
  const solution =
    (api.store.state.tables?.solution ?? []).find((row) => lower(row.solutionid) === lower(owner))?.uniquename ?? owner;
  const noun =
    {
      entity: 'Entity',
      attribute: 'Attribute',
      relationship: 'Relationship',
      key: 'EntityKey',
      optionset: 'OptionSet',
    }[kind] ?? kind;
  throw managedDeletion(noun, label, solution);
}
// InvalidDeleteOnProtectedComponent; the HTTP status and the solution name in the text are guesses.
const managedDeletion = (noun, label, solution) =>
  new DataError(
    `You cannot delete ${noun} ${label}. Deletion cannot be performed when ${noun} is managed (solution ${solution}).`,
    400,
    'ManagedComponentModification',
    { innerCode: '0x8004F013' },
  );

// True when an unmanaged customization sits on top of the managed stack: the import kept an existing definition (activeOnTop),
// or a metadata change came after the layer's last managed write (seq).
export function activeOnTop(api, layer) {
  if (layer.activeOnTop === true) return true;
  return (api.store.state.dataverse?.metadataLog ?? []).some(
    (entry) =>
      entry.seq > (layer.seq ?? 0) &&
      entry.op === 'change' &&
      entry.kind === layer.kind &&
      lower(entry.logical) === lower(layer.logical) &&
      (layer.kind === 'entity' || lower(entry.name ?? '') === lower(layer.name)),
  );
}
// Projects ownership onto the definitions the metadata reader serves (IsManaged): managedLayer is true on a table's
// dataverseMetadata, a column (mapping field and its customColumns copy), an alternate key and a relationship entry while a
// managed layer holds them, and absent otherwise. The stacks stay the source of truth; this runs after every stack change and
// on reseed, so a reloaded mapping gets its flags back.
export function projectManagedFlags(api) {
  const state = api.store.state;
  const owned = new Set(
    Object.entries(state.dataverse?.managedLayers ?? {})
      .filter(([, layer]) => layerStack(layer).length)
      .map(([id]) => id),
  );
  const has = owned.size ? (kind, logical, name) => owned.has(managedLayerId(api, kind, logical, name)) : () => false;
  const mark = (target, on) => {
    if (!target) return;
    if (on) target.managedLayer = true;
    else delete target.managedLayer;
  };
  for (const [logical, mapping] of Object.entries(state.mappings ?? {}))
    projectMappingManagedFlags(state, logical, mapping, has, mark);
  for (const [name, set] of Object.entries(state.dataverse?.globalOptionSets ?? {}))
    if (set && typeof set === 'object') mark(set, has('optionset', name));
}

function projectMappingManagedFlags(state, logical, mapping, has, mark) {
  const tableOwned = has('entity', logical);
  if (tableOwned) {
    let metadata = mapping.dataverseMetadata;
    if (metadata == null) {
      metadata = {};
      mapping.dataverseMetadata = metadata;
    }
    metadata.managedLayer = true;
  } else if (mapping.dataverseMetadata) delete mapping.dataverseMetadata.managedLayer;
  const bucket = state.dataverse?.customColumns?.[logical] ?? {};
  for (const [name, field] of Object.entries(mapping.fields ?? {})) {
    if (!field || typeof field !== 'object') continue;
    const on = has('attribute', logical, name);
    if (on && field.managedLayer !== true)
      mapping.fields[name] = { ...field, managedLayer: true }; // a field object may be shared
    else if (!on && field.managedLayer) mapping.fields[name] = (({ managedLayer, ...rest }) => rest)(field);
    mark(bucket[name], on);
  }
  for (const key of mapping.alternateKeys ?? []) mark(key, has('key', logical, key.name));
  for (const [nav, rel] of Object.entries(mapping.relationships ?? {}))
    mark(rel, has('relationship', null, schemaOf(logical, nav, rel)));
}

// Solution membership. A metadata write that names a solution in the MSCRM.SolutionUniqueName header adds the components it
// creates or changes to that solution: state.dataverse.solutionComponents[uniqueName] = [{ kind, logical, name }]. The components are
// the entries the write appended to metadataLog (kinds: entity, attribute, relationship, optionset).
// A DELETE ignores the solution header: one that names no solution still deletes (live cov12-operations 1797711799942
// r12-solution-header-unknown-on-put-and-delete: the PUT 404, the DELETE 204 and its gone read 404).
export const solutionHeadersOf = (c) => (c.method === 'DELETE' ? undefined : c.headers);
const solutionHeaderOf = (headers) =>
  String(
    Object.entries(headers ?? {}).find(([name]) => lower(name) === 'mscrm.solutionuniquename')?.[1] ?? '',
  ).trim() || null;
export const lastMetadataSeq = (api) => api.store.state.dataverse?.metadataLog?.at(-1)?.seq ?? 0;
export function addSolutionComponents(api, solution, entries, options) {
  noteComponents(api, solution, entries);
  addSolutionComponentRows(api, solution, entries, options);
}
function noteComponents(api, solution, entries) {
  const state = api.store.state;
  let dataverse = state.dataverse;
  if (dataverse == null) {
    dataverse = {};
    state.dataverse = dataverse;
  }
  let bag = dataverse.solutionComponents;
  if (bag == null) {
    bag = {};
    dataverse.solutionComponents = bag;
  }
  const list = (bag[lower(solution)] ??= []);
  for (const entry of entries) {
    const key = `${entry.kind}|${lower(entry.logical)}|${lower(entry.name ?? '')}`;
    if (!list.some((item) => `${item.kind}|${lower(item.logical)}|${lower(item.name ?? '')}` === key))
      list.push({ kind: entry.kind, logical: entry.logical, name: entry.name ?? null });
  }
}

/**
 * Adds a component row that a request wrote to the unmanaged solution the request names; a managed one is ignored (Learn
 * "Use optional parameters"). A row of another table joins no solution (recorded 2026-12-24, two runs).
 */
export function joinSolution(api, c, table, id) {
  if (!Object.hasOwn(RECORD_COMPONENT_TYPE, table)) return;
  const name = namedSolution(api, solutionHeadersOf(c));
  const solution = name && solutionRowOf(api.store, name);
  if (!solution || solution.ismanaged === true) return;
  const entries = [{ kind: table, logical: table, name: id, id, type: RECORD_COMPONENT_TYPE[table] }];
  // A view of a table that is in the solution with all its parts is there already: the note tells the export to write it anew.
  if (table === 'savedquery' && wholeTables(api, solution).has(viewTable(api.store, id)))
    return noteComponents(api, name, entries);
  if (table === 'appmodule') entries.push(appSettingOf(id));
  addSolutionComponents(api, name, withViewTables(api, entries));
}

/** Takes a deleted component row out of every solution at once, an app with its setting (recorded 2026-12-24, two runs). */
export function leaveSolutionsAsRow({ store }, table, id) {
  if (!Object.hasOwn(RECORD_COMPONENT_TYPE, table)) return;
  const gone = new Set([lower(id)]);
  if (table === 'appmodule') gone.add(lower(appSettingOf(id).id));
  const rows = store.state.tables.solutioncomponent ?? [];
  for (let at = rows.length - 1; at >= 0; at -= 1)
    if (gone.has(lower(rows[at].objectid))) store.removeRow('solutioncomponent', rows, at);
}

// Dataverse makes a component of type AppSetting beside each app (recorded 2026-12-24, two runs). Mirage has no such row: the
// member has an id made from the app's.
const APP_SETTING_NAMESPACE = 'c6a0f1c2-52d5-4f0e-8a3f-0f1f1f0b8f52';
function appSettingOf(app) {
  const id = uuidV5(APP_SETTING_NAMESPACE, lower(app));
  return { kind: 'appsetting', logical: 'appsetting', name: id, id, type: APP_SETTING_TYPE };
}

const viewTable = (store, id) =>
  lower(store.state.tables.savedquery?.find((row) => lower(row.savedqueryid) === lower(id))?.returnedtypecode);
/** The tables that `solution` holds with all their parts, by logical name. */
function wholeTables(api, solution) {
  const held = new Set(
    (api.store.state.tables.solutioncomponent ?? [])
      .filter(
        (row) =>
          lower(row.solutionid) === lower(solution.solutionid) &&
          row.componenttype === SOLUTION_COMPONENT_TYPE.entity &&
          !row.rootcomponentbehavior,
      )
      .map((row) => lower(row.objectid)),
  );
  if (!held.size) return new Set();
  const idOf = (logical) => componentObjectId({ kind: 'entity', logical, name: null }, orgId(api), mappings(api));
  return new Set(Object.keys(mappings(api) ?? {}).filter((logical) => held.has(idOf(logical))));
}
/** The entries with the table of each view, without its other parts (recorded 2026-12-24, two runs). */
export function withViewTables(api, entries) {
  const tables = entries
    .filter((entry) => entry.type === VIEW_TYPE)
    .map((entry) => viewTable(api.store, entry.id))
    .filter((logical) => mappings(api)?.[logical]);
  return [...entries, ...tables.map((logical) => ({ kind: 'entity', logical, name: null, behavior: 1 }))];
}

// solutioncomponent rows. A component joins the named solution and the Default solution (the solution header adds it to the
// default solution too). objectid is the component's MetadataId (for MetadataBase components the component id is the
// MetadataId), the id the metadata reader returns, so it is stable across export and import into the same organization.
// ponytail: the Default solution row is created on first use with no publisher; the bag above stays the export source.
export const DEFAULT_SOLUTION = 'Default';
const DEFAULT_SOLUTION_ID = 'fd140aaf-4df4-11dd-bd17-0019b9312238'; // the Default solution's fixed id
/** The solution component id (MetadataId) of a metadata component entry { kind, logical, name } in an organization. */
export const componentObjectId = (entry, organizationId, mappings = null) =>
  metadataComponentId(
    organizationId,
    entry.kind,
    lower(entry.logical),
    entry.name == null ? null : lower(entry.name),
    mappings,
  );
export function solutionRowOf(store, uniquename, { create = false } = {}) {
  const rows = (store.state.tables.solution ??= []);
  let row = rows.find((s) => lower(s.uniquename) === lower(uniquename));
  if (!row && create) {
    row = {
      solutionid: uniquename === DEFAULT_SOLUTION ? DEFAULT_SOLUTION_ID : randomUUID(),
      uniquename,
      isvisible: true,
      friendlyname: uniquename === DEFAULT_SOLUTION ? 'Default Solution' : uniquename,
      version: '1.0',
      ismanaged: false,
      installedon: null,
    };
    rows.push(row);
  }
  return row ?? null;
}
/** The version of the solution that a metadata write names, else of the Default solution. */
export function solutionVersionOf(api, headers) {
  const name = solutionHeaderOf(headers) ?? DEFAULT_SOLUTION;
  const layer = schemaOfApi(api)?.layers?.find(({ solution }) => lower(solution) === lower(name));
  return solutionRowOf(api.store, name)?.version ?? layer?.version ?? '1.0';
}
function addSolutionComponentRows(api, solution, entries, { defaultSolution = true } = {}) {
  const store = api.store;
  const rows = (store.state.tables.solutioncomponent ??= []);
  for (const name of new Set(defaultSolution ? [solution, DEFAULT_SOLUTION] : [solution])) {
    const row = solutionRowOf(store, name, { create: name === DEFAULT_SOLUTION });
    if (!row) continue; // a header that names no solution row adds the component to the Default solution only
    for (const entry of entries)
      if (name !== DEFAULT_SOLUTION || !isTablePart(store, entry)) addSolutionComponentRow(api, rows, row, entry);
  }
}
// The Default solution lists the table of a view or form, not the view or form (recorded 2026-12-24, two runs). A dashboard is
// a form without a table.
function isTablePart(store, { type, id }) {
  if (type === VIEW_TYPE) return true;
  const form = type === FORM_TYPE && store.state.tables.systemform?.find((row) => lower(row.formid) === lower(id));
  return Boolean(form?.objecttypecode) && lower(form.objecttypecode) !== 'none';
}

function addSolutionComponentRow(api, rows, solution, entry) {
  // A payload component (form, view, web resource, ...) carries its own type and row id; a metadata component its MetadataId.
  const metadata = SOLUTION_COMPONENT_TYPE[entry.kind] !== undefined;
  const componenttype = metadata ? SOLUTION_COMPONENT_TYPE[entry.kind] : entry.type;
  if (componenttype === undefined) return;
  const objectid = metadata ? componentObjectId(entry, orgId(api), mappings(api)) : lower(entry.id);
  const behavior = entry.behavior ?? 0;
  const known = rows.find(
    (r) =>
      lower(r.solutionid) === lower(solution.solutionid) &&
      lower(r.objectid) === objectid &&
      r.componenttype === componenttype,
  );
  if (known && (behavior !== 0 || !known.rootcomponentbehavior)) return;
  if (known) known.rootcomponentbehavior = 0;
  else
    rows.push({
      solutioncomponentid: randomUUID(),
      solutionid: solution.solutionid,
      objectid,
      componenttype,
      // A form has none (recorded 2026-12-24, two runs).
      rootcomponentbehavior: componenttype === FORM_TYPE ? null : behavior,
      ismetadata: metadata,
    });
  if (entry.kind === 'entity' && behavior === 0) dropViewMembers(api, rows, solution, entry.logical);
}
// The views of a table that joins with all its parts are no members of their own any more (recorded 2026-12-24, two runs).
function dropViewMembers(api, rows, solution, logical) {
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    const row = rows[at];
    if (row.componenttype !== VIEW_TYPE || lower(row.solutionid) !== lower(solution.solutionid)) continue;
    if (viewTable(api.store, row.objectid) === lower(logical)) rows.splice(at, 1);
  }
}
// Patch lock: a base solution that has patches is locked, so it cannot be changed or exported.
// Throws 0x80048538 when the row has patches. The caller passes the base solution row. The text names a patch by its id
// (recorded 2026-12-24, two runs); how it lists several is not recorded.
export function assertUnpatched(store, row) {
  const patches = (store.state.tables.solution ?? []).filter(
    (s) => s.parentsolutionid != null && lower(s.parentsolutionid) === lower(row.solutionid),
  );
  if (!patches.length) return;
  const ids = patches.map((p) => p.solutionid).join(', ');
  throw new DataError(`Cannot modify solution because it has the following patches: ${ids}.`, 400, 'InvalidRequest', {
    innerCode: '0x80048538',
  });
}

// The solution a write names in its header, or null. A name of no solution refuses the write (live cov4-operations 1797644103755
// r4-solution-header-unknown-solution), as does a base solution that has patches.
export function namedSolution(api, headers) {
  const solution = solutionHeaderOf(headers);
  if (!solution) return null;
  const solutions = api.store.state.tables.solution ?? [];
  const known = [
    DEFAULT_SOLUTION,
    ...solutions.map((s) => s.uniquename),
    ...(schemaOfApi(api)?.layers ?? []).map((layer) => layer.solution),
  ];
  if (!known.some((name) => lower(name) === lower(solution)))
    throw notFound(`The given solution unique name (${solution}) is not valid`);
  const base = solutions.find((s) => lower(s.uniquename) === lower(solution) && s.parentsolutionid == null);
  if (base) assertUnpatched(api.store, base);
  return solution;
}

// Runs a synchronous metadata write and records the components it created, or else the ones it changed, under the request's
// solution header, if any. updates: false leaves out what a write changes beside its own definition (a key changes its table).
export function withSolutionMembership(api, headers, fn, { updates = true } = {}) {
  const before = lastMetadataSeq(api);
  const solution = namedSolution(api, headers);
  const result = fn();
  if (solution && solutionRowOf(api.store, solution)?.ismanaged !== true) {
    const written = (op) =>
      (api.store.state.dataverse?.metadataLog ?? []).filter((entry) => entry.seq > before && entry.op === op);
    const added = written('add');
    addSolutionComponents(api, solution, added.length || !updates ? added : written('change'));
  }
  return result;
}

// Privilege for a metadata write: the seeded prv*Entity / prv*Attribute names that System Administrator and System Customizer
// hold (dataverse-security.mjs). Every metadata write and metadata message checks here. A request without a caller is refused.
// Impersonation: the impersonator (c.caller) needs prvActOnBehalfOfAnotherUser, and the
// privileges that apply are the intersection of the impersonator's and the impersonated user's (c.user), so the write is
// allowed only when both hold the privilege (principals.effectivePrincipal / privileges).
export function requireMetadataPrivilege(api, c, privilege, entity) {
  const caller = c.caller ?? c.user,
    user = c.user ?? caller;
  if (!caller)
    throw new DataError(`A metadata write needs an authenticated caller for ${privilege}.`, 403, 'PrivilegeDenied');
  const impersonating = lower(caller.systemuserid) !== lower(user.systemuserid);
  if (impersonating && !api.principals.canImpersonate(caller)) {
    throw privilegeDeniedError(caller, 'prvActOnBehalfOfAnotherUser', 'systemuser', {
      roleCount: api.principals.roles(caller).length,
      privilegeCount: api.principals.privileges(caller).size,
    });
  }
  const acting = impersonating && !user.impersonator ? api.principals.effectivePrincipal(caller, user) : user;
  const held = api.principals.privileges(acting);
  if (held.has(privilege)) return;
  throw privilegeDeniedError(acting, privilege, entity, {
    roleCount: api.principals.roles(acting).length,
    privilegeCount: held.size,
  });
}

// Label blocks: the default-language text, and labels keyed by LanguageCode (the shape optionOf reads).
const localizedOf = (block) => {
  const labels = block?.LocalizedLabels ?? [];
  if (!Array.isArray(labels)) throw bad('LocalizedLabels must be a collection of labels.');
  return labels;
};
const textOf = (block) =>
  block?.UserLocalizedLabel?.Label ?? localizedOf(block).find((l) => l?.Label != null)?.Label ?? null;
const labelsOf = (block) =>
  Object.fromEntries(
    localizedOf(block)
      .filter((l) => l?.Label != null)
      .map((l) => [String(l.LanguageCode ?? LCID), String(l.Label)]),
  );
// MergeLabels keeps the languages the write does not name; without it the write replaces them.
const mergedLabels = (previous, block, merge) => (merge ? { ...previous, ...labelsOf(block) } : labelsOf(block));
// The option messages take it as a parameter too.
const mergesLabels = (c, body) => body.MergeLabels === true || mergeLabelsHeader(c);
const mergeLabelsHeader = (c) =>
  Object.entries(c.headers ?? {}).some(
    ([name, value]) => lower(name) === 'mscrm.mergelabels' && lower(value) === 'true',
  );

function tableOf(api, name) {
  const logical = lower(requiredText(name, 'Table logical name'));
  if (!Object.hasOwn(mappings(api), logical)) throw missing(`Table ${logical}`);
  return mappings(api)[logical];
}

// A relationship create names its tables by logical name; an unknown one answers the service's text (live cov6-operations
// 1797653526063 r6-relationship-create-refusals.unknown-referenced).
function relationshipTable(api, name) {
  const logical = lower(requiredText(name, 'Table logical name'));
  if (!Object.hasOwn(mappings(api), logical))
    throw new DataError(`Could not find an entity with specified entity logicalname: ${logical}`, 404, 'NotFound', {
      innerCode: '0x80040217',
    });
  return mappings(api)[logical];
}
// A relationship name already taken (live cov6-operations 1797653526063 r6-relationship-create-refusals.many-to-many-rerun).
const relationshipNameTaken = (schemaName) =>
  new DataError(
    `The schema name ${schemaName} for type EntityRelationship is not unique. An ${schemaName} with same name already exists.`,
    400,
    'InvalidRequest',
    { innerCode: '0x80044363' },
  );
// A navigation name taken on either table (live cov6-operations 1797653526063 r6-relationship-create-refusals.rerun and
// .same-navigation).
const navigationTaken = (nav) =>
  new DataError(`NavigationPropertyName ${nav} is not unique within an entity`, 400, 'InvalidRequest', {
    innerCode: '0x80072551',
  });

// Only tables this API created are changed here; seeded and Solution tables keep their mappings.
function writable(table, logical) {
  if (table?.dataverseOnly !== true || table.dataverseMetadata?.createdByMetadataApi !== true) {
    throw bad(`${logical} is a solution table and cannot be changed through the Web API.`);
  }
}

const hasField = (table, name) => name === table.idColumn || Object.hasOwn(table.fields ?? {}, name);
const navTaken = (api, table, nav) =>
  Object.hasOwn(relationshipsOf(api.store, table.logicalName, table.relationships), nav);
const pathOf = (c) => new URL(String(c.url), c.origin).pathname;
/** A definition PUT names the definition by the request's own path in both headers, by id or by name (live
 * cov-operations-defs, cov3-operations-defs, cov4-operations and cov10-operations PUTs, cov12-operations 1797711799942
 * r12-put-table-and-column-by-metadataid.table and .column). */
export function echoedDefinition(c, result) {
  if (c.method !== 'PUT' || result?.status !== 204) return result;
  const url = `${c.origin}${pathOf(c)}`;
  return { ...result, headers: { ...result.headers, 'OData-EntityId': url, Location: url } };
}
// A created definition is named in both headers (live open54).
const createdDefinition = (c, set, id) => {
  const url = entityUrl(c.origin, c.version, set, id);
  return { status: 204, headers: { 'OData-EntityId': url, Location: url } };
};
// The schema name of a relationship entry; entries without one use the metadata default (dataverse-metadata.mjs).
const schemaOf = (logical, nav, rel) => rel.schemaName ?? (rel.intersect ? rel.intersect.entity : `${logical}_${nav}`);

// Every relationship entry written under a SchemaName.
function entriesOf(api, schemaName) {
  const found = [];
  for (const [logical, table] of Object.entries(mappings(api))) {
    for (const [nav, rel] of Object.entries(table.relationships ?? {})) {
      if (lower(schemaOf(logical, nav, rel)) === lower(schemaName)) found.push({ logical, nav, rel });
    }
  }
  return found;
}

// The table a relationship is logged under: the referencing side of a 1:N, else the first entry (N:N).
const primaryHit = (hits) => hits.find((hit) => !hit.rel.many) ?? hits[0];

// Origin guard: only a relationship this API created is customizable. Solution and seeded entries carry no
// isManaged: false / isCustomizable: true pair, so they are refused whatever table they reference. An N:N relationship
// also owns its intersect table, which must be one this API created.
function guardHits(api, schema, hits) {
  if (hits.some(({ rel }) => rel.isManaged !== false || rel.isCustomizable !== true)) {
    throw bad(`${schema} is a managed Solution relationship and cannot be changed or deleted.`); // no documented relationship-specific code
  }
  for (const { rel } of hits) if (rel.intersect) writable(mappings(api)[rel.intersect.entity], rel.intersect.entity);
}

// A relationship or lookup SchemaName carries the customization prefix, as tables do.
function prefixedName(name, type) {
  if (!SCHEMA_NAME.test(name)) throw schemaNameError(name, type);
  return name;
}

// A navigation property, lookup or intersect name is a plain identifier. Every name Object.prototype defines (and
// `prototype`) is refused, so a stored entry can never replace or shadow a member of the map it is written into.
const IDENTIFIER = /^[A-Za-z_]\w*$/;
const isPrototypeKey = (value) => value === 'prototype' || value in Object.prototype;
function identifierOf(value, what) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value) || isPrototypeKey(value))
    throw bad(`${what} ${String(value)} is not a valid name.`);
  return value;
}

function lookupNameOf(lookup) {
  // Assumed: a missing LogicalName is derived from SchemaName, lowercased.
  if (lookup?.SchemaName != null) prefixedName(requiredText(lookup.SchemaName, 'SchemaName'), 'Attribute');
  return identifierOf(lower(requiredText(lookup?.LogicalName ?? lookup?.SchemaName, 'Lookup.LogicalName')), 'Lookup');
}

function lookupField(lookup, targets, dataverseType) {
  const label = textOf(lookup.DisplayName),
    labels = labelsOf(lookup.DisplayName),
    descriptionLabels = labelsOf(lookup.Description);
  const required = lower(typeof lookup.RequiredLevel === 'string' ? lookup.RequiredLevel : lookup.RequiredLevel?.Value);
  return {
    dataverseType,
    targets,
    ...(label ? { label } : {}),
    ...(Object.keys(labels ?? {}).length > 1 ? { labels } : {}),
    ...(Object.keys(descriptionLabels ?? {}).length ? { descriptionLabels } : {}),
    ...(required && required !== 'none' ? { requiredLevel: required } : {}),
    ...(lookup.SchemaName ? { schemaName: lookup.SchemaName } : {}),
  };
}

// A parental relationship: any one of Assign, Delete, Reparent, Share or Unshare cascades. Learn "Microsoft Dataverse table
// relationships" (Parental table relationships): "any 1:N table relationship where one of the cascading options in the
// Parental column ... is true" (Cascade All, Active or User-owned; Delete: Cascade All), and no new relationship may
// have such an action when its related table is already related through one. The hosted probe covers only a second
// relationship with every action Cascade; a single cascading action follows Learn.
const PARENTAL_ACTIONS = ['assign', 'delete', 'reparent', 'share', 'unshare'];
const CASCADING = new Set(['Cascade', 'Active', 'UserOwned']);
const parental = (cascade) => PARENTAL_ACTIONS.some((action) => CASCADING.has(cascadeAction(cascade, action)));

// A table has one parental relationship: a second one through another lookup is refused (native, hosted probe 2026-11-26, and
// live cov6-operations 1797653526063 r6-second-parental-relationship-conflict, three fresh attempts and a Delete-only one:
// 400 0x80047007 MultipleParentsNotSupported with this text, naming the existing parent table by its MetadataId). The
// lookups of one polymorphic or customer column are one relationship each and may all be parental (Learn).
function assertSingleParent(api, referencingLogical, referencedLogical, lookupName, cascade) {
  if (!parental(cascade)) return;
  for (const [parent, references] of api.store.referencesByTable({ admin: true }))
    for (const reference of references)
      if (reference.entity === referencingLogical && reference.column !== lookupName && parental(reference.cascade))
        throw new DataError(
          `Entity: ${referencingLogical} is parented to Entity with id: ${metadataComponentId(orgId(api), 'entity', parent, null, mappings(api))} and name ${parent}. Cannot create another parental relation with Entity: ${referencedLogical}`,
          400,
          'MultipleParentsNotSupported',
          { innerCode: '0x80047007' },
        );
}

// Validates one 1:N relationship and returns the plan. Nothing is written here. The lookup lands on the referencing table,
// so that table must be writable; the referenced table may be any table.
function planOneToMany(api, body, { lookupName, referencingNav, extend = false }) {
  const schemaName = requiredText(body.SchemaName, 'SchemaName');
  const referencedLogical = lower(requiredText(body.ReferencedEntity, 'ReferencedEntity'));
  const referencingLogical = lower(requiredText(body.ReferencingEntity, 'ReferencingEntity'));
  const referenced = relationshipTable(api, referencedLogical);
  const referencing = relationshipTable(api, referencingLogical);
  writable(referencing, referencingLogical);
  prefixedName(schemaName, 'EntityRelationship');
  const cascade = assertElasticOneToMany({ referencing, referenced, cascade: body.CascadeConfiguration }); // elastic rules (dataverse-elastic.mjs)
  const referencedAttribute = lower(body.ReferencedAttribute ?? referenced.idColumn); // assumed default: the key
  const referencedNav = identifierOf(body.ReferencedEntityNavigationPropertyName ?? schemaName, 'Navigation property');
  // The service checks the referenced navigation name, then the lookup column (live cov6-operations 1797653526063: a re-run
  // of a create is refused for its navigation name, a reused lookup, whose navigation is named after it, for the column).
  // Assumed: the referencing navigation next, and the relationship name after the parental rule.
  if (navTaken(api, referenced, referencedNav)) throw navigationTaken(referencedNav);
  if (!extend && hasField(referencing, lookupName)) throw attributeExists(lookupName, referencingLogical);
  if (navTaken(api, referencing, referencingNav)) throw navigationTaken(referencingNav);
  assertSingleParent(api, referencingLogical, referencedLogical, lookupName, cascade ?? body.CascadeConfiguration);
  if (entriesOf(api, schemaName).length) throw relationshipNameTaken(schemaName);
  if (!hasField(referenced, referencedAttribute))
    throw missing(`Attribute ${referencedLogical}.${referencedAttribute}`);
  const hierarchical = body.IsHierarchical === true;
  return {
    schemaName,
    referencedLogical,
    referencingLogical,
    referencedAttribute,
    lookupName,
    referencedNav,
    referencingNav,
    hierarchical,
    ...(cascade ? { cascade } : {}),
    ...(body.AssociatedMenuConfiguration ? { associatedMenu: menuOf(body.AssociatedMenuConfiguration) } : {}),
  };
}

// An AssociatedMenuConfiguration as the relationship stores it: the members a body names, the label by language.
const MENU_MEMBERS = {
  Behavior: 'behavior',
  Group: 'group',
  Order: 'order',
  IsCustomizable: 'isCustomizable',
  AvailableOffline: 'availableOffline',
  Icon: 'icon',
  MenuId: 'menuId',
  QueryApi: 'queryApi',
  ViewId: 'viewId',
};
function menuOf(block) {
  const menu = {};
  for (const [property, member] of Object.entries(MENU_MEMBERS))
    if (block?.[property] !== undefined) menu[member] = block[property];
  if (block?.Label !== undefined) menu.labels = labelsOf(block.Label);
  return menu;
}

// The menus a many-to-many body names, customizable as the service stores them (live cov9-operations 1797672111399
// r9-relationship-create-learn-menu-and-navigation-names.many.read: UseLabel, Order 10000, IsCustomizable true).
function manyToManyMenus(body) {
  const menus = {};
  if (body.Entity1AssociatedMenuConfiguration)
    menus.menu1 = { isCustomizable: true, ...menuOf(body.Entity1AssociatedMenuConfiguration) };
  if (body.Entity2AssociatedMenuConfiguration)
    menus.menu2 = { isCustomizable: true, ...menuOf(body.Entity2AssociatedMenuConfiguration) };
  return menus;
}

// What the service gives a 1:N relationship the Web API creates (live cov4-operations 1797644103755 setup.relationship.read):
// behavior 1 (SecurityTypes Append), version 1.0 and a menu shown under the collection name.
const CREATED_ONE_TO_MANY = {
  relationshipBehavior: 1,
  introducedVersion: '1.0',
  associatedMenu: { behavior: 'UseCollectionName', order: 10000, isCustomizable: true },
};

// Writes the plan: the lookup column (when this plan creates it) and both navigation entries.
function writeOneToMany(api, plan, field) {
  const referenced = mappings(api)[plan.referencedLogical];
  const referencing = mappings(api)[plan.referencingLogical];
  if (field) {
    let fields = referencing.fields;
    if (fields == null) {
      fields = {};
      referencing.fields = fields;
    }
    fields[plan.lookupName] = field;
    // A lookup to an elastic table also gets <lookup>pid, the partitionid of the row it points at.
    if (isElastic(referenced)) referencing.fields[partitionColumnOf(plan.lookupName)] = { dataverseType: 'nvarchar' };
    logMetadataChange(api, 'add', 'attribute', plan.referencingLogical, plan.lookupName);
  }
  const shared = {
    schemaName: plan.schemaName,
    isManaged: false,
    isCustomizable: true, // created through the metadata API: a custom component

    // A created relationship archives by removing the link unless the caller names another action (live cov-operations-defs
    // def-put-relationship.read).
    cascade: { Archive: 'RemoveLink', ...plan.cascade },
    ...(plan.created ? { ...CREATED_ONE_TO_MANY } : {}),
    ...(plan.associatedMenu || plan.created
      ? { associatedMenu: { ...(plan.created ? CREATED_ONE_TO_MANY.associatedMenu : {}), ...plan.associatedMenu } }
      : {}),
    ...(plan.hierarchical ? { hierarchical: true } : {}),
  };
  let referencedRelationships = referenced.relationships;
  if (referencedRelationships == null) {
    referencedRelationships = {};
    referenced.relationships = referencedRelationships;
  }
  referencedRelationships[plan.referencedNav] = {
    entity: plan.referencingLogical,
    from: plan.referencedAttribute,
    to: plan.lookupName,
    many: true,
    partner: plan.referencingNav,
    ...shared,
  };
  let referencingRelationships = referencing.relationships;
  if (referencingRelationships == null) {
    referencingRelationships = {};
    referencing.relationships = referencingRelationships;
  }
  referencingRelationships[plan.referencingNav] = {
    entity: plan.referencedLogical,
    from: plan.lookupName,
    to: plan.referencedAttribute,
    many: false,
    partner: plan.referencedNav,
    ...shared,
  };
  logMetadataChange(api, 'add', 'relationship', plan.referencingLogical, plan.schemaName);
}

/**
 * The relationships a table created with HasActivities gets to each activity table the organization has: the activity's
 * regarding lookup (its column stays, the table becomes one more target) and the table's collection of them
 * (dataverse-standard.mjs activityRelationshipTemplates).
 */
export function addActivityRelationships(api, logical) {
  const table = mappings(api)[logical];
  const schema = table.dataverseMetadata?.schemaName ?? logical;
  for (const t of activityRelationshipTemplates()) {
    const activity = mappings(api)[t.activity];
    if (!activity) continue;
    const plan = {
      schemaName: `${schema}_${t.suffix}`,
      referencedLogical: logical,
      referencingLogical: t.activity,
      referencedAttribute: table.idColumn,
      lookupName: t.attribute,
      referencedNav: `${schema}_${t.suffix}`,
      referencingNav: `${t.head}${logical}${t.tail}`,
      cascade: { ...t.cascade },
    };
    writeOneToMany(api, plan, null);
    const field = activity.fields?.[t.attribute];
    if (Array.isArray(field?.targets) && !field.targets.includes(logical)) field.targets.push(logical);
  }
}

// extend: an imported relationship of a polymorphic lookup adds its table to the column an earlier one created.
// One relationship per table is the hierarchical one, so a new one takes the designation over (live cov2-operations-defs
// 1797636574826 def-second-parental-relationship.hierarchical-again answers 204; Learn: "only one relationship per table
// can be defined as the hierarchical relationship").
function takeOverHierarchy(api, logical) {
  const table = mappings(api)[logical];
  const held = Object.entries(table.relationships ?? {}).filter(([, rel]) => rel.hierarchical);
  for (const schema of new Set(held.map(([nav, rel]) => schemaOf(logical, nav, rel))))
    for (const { rel } of entriesOf(api, schema)) delete rel.hierarchical;
}

// created: the Web API creates the relationship (a Solution import keeps what its source gives).
export function createOneToMany(api, body, { extend = false, created = false } = {}) {
  const lookupName = lookupNameOf(body.Lookup);
  const plan = planOneToMany(api, body, {
    lookupName,
    // The lookup's navigation is named by its SchemaName as sent, case kept (live cov9-operations 1797672111399
    // r9-relationship-create-learn-menu-and-navigation-names.read: pqwp_ParentOne).
    referencingNav: identifierOf(
      body.ReferencingEntityNavigationPropertyName ?? body.Lookup?.SchemaName ?? lookupName,
      'Navigation property',
    ),
    extend,
  });
  plan.created = created;
  if (plan.hierarchical) takeOverHierarchy(api, plan.referencingLogical);
  writeOneToMany(api, plan, extend ? null : lookupField(body.Lookup, [plan.referencedLogical], 'lookup'));
  if (extend) {
    const { targets } = mappings(api)[plan.referencingLogical].fields[lookupName];
    setTargets(api, plan.referencingLogical, lookupName, [...new Set([...targets, plan.referencedLogical])]);
  }
  return plan.schemaName;
}

// A lookup whose targets are the referenced tables of one-to-many relationships; the first relationship creates the column.
function createPolymorphic(api, body, type = 'lookup') {
  const pairs = body.OneToManyRelationships ?? [];
  if (!Array.isArray(pairs) || !pairs.length)
    throw bad('A multi-table lookup needs at least one OneToManyRelationships entry.');
  const lookupName = lookupNameOf(body.Lookup);
  const plans = pairs.map((rel) =>
    planOneToMany(api, rel, {
      lookupName,
      // Assumed default: each navigation is named per target so the relationships do not collide.
      referencingNav: identifierOf(
        rel.ReferencingEntityNavigationPropertyName ?? `${lookupName}_${lower(rel.ReferencedEntity)}`,
        'Navigation property',
      ),
    }),
  );
  const [first] = plans;
  if (plans.some((p) => p.referencingLogical !== first.referencingLogical))
    throw bad('All relationships must reference the same table.');
  const targets = plans.map((p) => p.referencedLogical);
  if (new Set(targets).size !== targets.length) throw bad('The relationships must reference different tables.');
  if (new Set(plans.map((p) => p.schemaName)).size !== plans.length)
    throw bad('The relationships must have distinct schema names.');
  if (new Set(plans.map((p) => p.referencingNav)).size !== plans.length)
    throw bad('The relationships must have distinct navigation names.');
  writeOneToMany(api, first, lookupField(body.Lookup, targets, type));
  for (const plan of plans.slice(1)) writeOneToMany(api, plan, null);
  return {
    RelationshipIds: plans.map((plan) => relationshipId(api, plan.schemaName)),
    AttributeId: attributeId(api, first.referencingLogical, lookupName),
  };
}

function createCustomerRelationships(api, body) {
  if ((body.OneToManyRelationships ?? []).length !== 2)
    throw bad('CreateCustomerRelationships needs exactly two OneToManyRelationships.');
  return createPolymorphic(api, body, 'customer');
}

export function createManyToMany(api, body) {
  const schemaName = requiredText(body.SchemaName, 'SchemaName');
  const l1 = lower(requiredText(body.Entity1LogicalName, 'Entity1LogicalName'));
  const l2 = lower(requiredText(body.Entity2LogicalName, 'Entity2LogicalName'));
  const intersect = identifierOf(
    lower(requiredText(body.IntersectEntityName, 'IntersectEntityName')),
    'Intersect table',
  );
  const e1 = relationshipTable(api, l1);
  const e2 = relationshipTable(api, l2);
  assertElasticManyToMany(e1, e2); // no N:N with an elastic table (dataverse-elastic.mjs)
  prefixedName(schemaName, 'EntityRelationship');
  if (entriesOf(api, schemaName).length || mappings(api)[intersect]) throw relationshipNameTaken(schemaName);
  const attr1 = identifierOf(lower(body.Entity1IntersectAttribute ?? e1.idColumn), 'Intersect attribute');
  const attr2 = identifierOf(lower(body.Entity2IntersectAttribute ?? e2.idColumn), 'Intersect attribute');
  const nav1 = identifierOf(body.Entity1NavigationPropertyName ?? schemaName, 'Navigation property');
  const nav2 = identifierOf(body.Entity2NavigationPropertyName ?? schemaName, 'Navigation property');
  // A self-referencing relationship has both sides on one table: its intersect columns and navigation names must differ.
  if (
    l1 === l2 &&
    (!body.Entity1IntersectAttribute || !body.Entity2IntersectAttribute || attr1 === attr2 || nav1 === nav2)
  ) {
    throw bad(
      'A self-referencing many-to-many relationship needs distinct Entity1 and Entity2 intersect attributes and navigation names.',
    );
  }
  if (navTaken(api, e1, nav1)) throw navigationTaken(nav1);
  if (navTaken(api, e2, nav2)) throw navigationTaken(nav2);

  mappings(api)[intersect] = {
    logicalName: intersect,
    entitySet: customIntersectSetName(intersect) ?? pluralizeEntitySetName(intersect),
    intersect: true,
    idColumn: `${intersect}id`,
    userConfigured: true,
    dataverseOnly: true,
    dataverseMetadata: { createdByMetadataApi: true },
    fields: {
      [attr1]: { dataverseType: 'uniqueidentifier', targets: [l1] },
      [attr2]: { dataverseType: 'uniqueidentifier', targets: [l2] },
    },
    relationships: {},
  };
  api.store.state.tables[intersect] ??= [];
  // The intersect table's privileges, as a Solution-defined N:N gets them when the security tables are seeded.
  grantTablePrivileges(api.store, orgId(api), intersect);
  let relationships1 = e1.relationships;
  if (relationships1 == null) {
    relationships1 = {};
    e1.relationships = relationships1;
  }
  const menus = manyToManyMenus(body);
  relationships1[nav1] = {
    ...menus,
    entity: l2,
    from: e1.idColumn,
    to: e2.idColumn,
    many: true,
    schemaName,
    partner: nav2,
    isManaged: false,
    isCustomizable: true,
    intersect: { entity: intersect, from: attr1, to: attr2 },
  };
  let relationships2 = e2.relationships;
  if (relationships2 == null) {
    relationships2 = {};
    e2.relationships = relationships2;
  }
  relationships2[nav2] = {
    ...menus,
    entity: l1,
    from: e2.idColumn,
    to: e1.idColumn,
    many: true,
    schemaName,
    partner: nav1,
    isManaged: false,
    isCustomizable: true,
    intersect: { entity: intersect, from: attr2, to: attr1 },
  };
  resyncMessageFilters(api); // the intersect table's sdkmessagefilter rows come with it, as with any table
  logMetadataChange(api, 'add', 'entity', intersect);
  logMetadataChange(api, 'add', 'relationship', l1, schemaName);
  return schemaName;
}

// Key of a PUT or DELETE: the MetadataId the create response named, or the SchemaName alternate key (SchemaName='x').
function schemaByKey(api, key) {
  const named = /^SchemaName=['"]?([^'"]+)['"]?$/i.exec(metadataIdAsName(key, 'SchemaName'))?.[1];
  const wanted = lower(named ?? key);
  for (const [logical, table] of Object.entries(mappings(api))) {
    for (const [nav, rel] of Object.entries(table.relationships ?? {})) {
      const schema = schemaOf(logical, nav, rel);
      if (lower(named ? schema : relationshipId(api, schema)) === wanted) return schema;
    }
  }
  // Live cov2-operations-defs cleanup.relationship.ac: a relationship named by SchemaName that is not there.
  if (named) throw notFound(`Could not find an Entity Relationship with specified schema name: ${named}`);
  throw missingDefinition('RelationshipMetadataBase', key);
}

// A PUT replaces the whole configuration: a member it leaves out has no value to take (live cov-operations-defs
// def-put-relationship).
const CASCADE_MEMBERS = ['Assign', 'Delete', 'Merge', 'Reparent', 'Share', 'Unshare', 'RollupView', 'Archive'];
function assertWholeCascade(cascade) {
  if (cascade && CASCADE_MEMBERS.some((name) => cascade[name] == null))
    throw new DataError('Nullable object must have a value.', 400, 'InvalidRequest', { innerCode: '0x80060888' });
}

function updateRelationship(api, c, key) {
  const schema = schemaByKey(api, key);
  const body = c.body ?? {};
  const merge = mergeLabelsHeader(c);
  // The service finds the relationship by the SchemaName the body gives (live cov4-operations 1797644103755
  // r4-relationship-put-success.schema-name-change).
  if (body.SchemaName && lower(body.SchemaName) !== lower(schema))
    throw notFound(`Could not find an Entity Relationship with specified schema name: ${body.SchemaName}`);
  const hits = entriesOf(api, schema);
  guardHits(api, schema, hits);
  assertWholeCascade(body.CascadeConfiguration);
  for (const { rel } of hits) {
    if (body.CascadeConfiguration) rel.cascade = body.CascadeConfiguration;
    if (body.AssociatedMenuConfiguration)
      rel.associatedMenu = { ...rel.associatedMenu, ...menuOf(body.AssociatedMenuConfiguration) };
    if (body.DisplayName) rel.displayLabels = mergedLabels(rel.displayLabels, body.DisplayName, merge);
    if (body.Description) rel.descriptionLabels = mergedLabels(rel.descriptionLabels, body.Description, merge);
  }
  logMetadataChange(api, 'change', 'relationship', primaryHit(hits).logical, schema);
  return { status: 204 };
}

// Removes the navigation entries of one relationship, its intersect table (N:N) or its lookup column (1:N, unless another
// relationship still uses the column). No privilege or writable check: the callers decide that.
export function dropRelationship(api, schema) {
  const hits = entriesOf(api, schema);
  if (!hits.length) return;
  const intersect = hits.find((hit) => hit.rel.intersect)?.rel.intersect.entity;
  for (const { logical, nav } of hits) delete mappings(api)[logical].relationships[nav];
  logMetadataChange(api, 'delete', 'relationship', primaryHit(hits).logical, schema);
  if (intersect) {
    revokeTablePrivileges(api.store, orgId(api), intersect);
    delete mappings(api)[intersect];
    delete api.store.state.tables?.[intersect];
    resyncMessageFilters(api);
    logMetadataChange(api, 'delete', 'entity', intersect);
    return;
  }
  for (const hit of hits.filter((h) => !h.rel.many)) {
    const table = mappings(api)[hit.logical];
    const field = hit.rel.from;
    const remaining = Object.values(table.relationships ?? {}).filter((rel) => !rel.many && rel.from === field);
    const elastic = (rel) => isElastic(mappings(api)[rel.entity]);
    const partition = partitionColumnOf(field);
    if (elastic(hit.rel) && !remaining.some(elastic) && table.fields?.[partition])
      dropColumn(api, hit.logical, partition);
    if (remaining.length) {
      setTargets(
        api,
        hit.logical,
        field,
        remaining.map((rel) => rel.entity),
      );
      continue;
    }
    if (table.fields) dropColumn(api, hit.logical, field);
  }
}

// The tables a lookup refers to, on the served definition and on the stored one of an imported column.
function setTargets(api, logical, name, targets) {
  const { state } = api.store;
  for (const fields of [state.mappings[logical].fields, state.dataverse?.customColumns?.[logical]])
    if (fields?.[name]) fields[name].targets = [...targets];
}

// The calculated and rollup columns whose formula names a component (live cov-writes-defs cleanup.relationship: one rollup
// column over the relationship kept it, 0x8004f01f).
function formulaUsers(api, name) {
  const named = new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/\W/g, '')}($|[^A-Za-z0-9_])`, 'i');
  return Object.values(mappings(api)).flatMap((table) =>
    Object.values(table.fields ?? {}).filter((field) =>
      named.test(String(field?.formulaDefinition ?? field?.columnMetadata?.formulaDefinition ?? '')),
    ),
  );
}

/** DELETE of a relationship by MetadataId or SchemaName='x', with the managed, writable and dependency checks. */
export function deleteRelationship(api, key) {
  const schema = schemaByKey(api, key);
  assertNotManaged(api, 'relationship', null, schema, schema);
  guardHits(api, schema, entriesOf(api, schema));
  const users = formulaUsers(api, schema);
  if (users.length)
    throw new DataError(
      `The EntityRelationship(${relationshipId(api, schema)}) component cannot be deleted because it is referenced by ${users.length} other components. For a list of referenced components, use the RetrieveDependenciesForDeleteRequest.`,
      400,
      'InvalidRequest',
      { innerCode: '0x8004f01f' },
    );
  dropRelationship(api, schema);
  return { status: 204 };
}

/** A table delete cascades: every relationship that names the table, on either side, goes with it (no writable check). */
export function removeRelationshipsOf(api, logical) {
  const schemas = new Set();
  for (const [owner, table] of Object.entries(mappings(api))) {
    for (const [nav, rel] of Object.entries(table.relationships ?? {})) {
      if (owner === logical || rel.entity === logical || rel.intersect?.entity === logical)
        schemas.add(schemaOf(owner, nav, rel));
    }
  }
  for (const schema of schemas) dropRelationship(api, schema);
}

// Global option sets: keyed by Name in state.dataverse.globalOptionSets.
function findSet(api, name) {
  const wanted = lower(name);
  return Object.values(globalSets(api)).find((set) => lower(set.name) === wanted) ?? null;
}

const schemaOfApi = (api) => (typeof api.schema === 'function' ? api.schema() : api.schema);
// The declared choices deleted here, by lower-case name: their source still holds them.
const deletedChoices = (api) => api.store.state.dataverse?.deletedChoices ?? [];

/** The global choices the standard catalogue and the Solution sources declare, by lower-case name. */
export function declaredSets(api) {
  const sets = new Map(
    [standardGlobalOptionSets(), schemaOfApi(api)?.optionSets ?? {}]
      .flatMap((sets) => Object.values(sets))
      .map((set) => [lower(set.name), set]),
  );
  for (const name of deletedChoices(api)) sets.delete(name);
  return sets;
}

/** Whether a file belongs to a Solution source: a file of its folder, or of its zip (path!/name). */
export const inSource = (file, layer) =>
  String(file).startsWith(layer.dir) && ['', '/', '\\', '!'].includes(String(file).charAt(layer.dir.length));

// The global choice a write changes. The first change to a declared one starts from the list it has, as the organization's own
// copy (edited), which the choice and every column bound to it are served from (column-options.mjs withEditedOptions).
function writableSet(api, name) {
  const stored = findSet(api, name);
  const declared = declaredSets(api).get(lower(name));
  if (!declared || stored?.edited) return stored;
  if (declared.type && declared.type !== 'picklist') throw bad(`${declared.name} is not a picklist choice.`);
  if (stored) delete globalSets(api)[stored.name];
  const { source, sources, states, statuses, ...facts } = structuredClone(declared); // NOSONAR: the rest is the choice itself
  const copy = {
    ...facts,
    options: copyOptions(facts, 'options'),
    ...(stored?.managedLayer ? { managedLayer: true } : {}),
    edited: true,
  };
  globalSets(api)[declared.name] = copy;
  return copy;
}

function setByKey(api, key) {
  const named = /^Name=['"]?([^'"]+)['"]?$/i.exec(metadataIdAsName(key, 'Name'));
  const names = [...Object.keys(globalSets(api)), ...[...declaredSets(api).values()].map((set) => set.name)];
  const name = named ? named[1] : names.find((item) => lower(globalId(api, item)) === lower(key));
  const set = name && writableSet(api, name);
  // Live cov2-operations-defs def-put-global-choice-options and cleanup.choice: a set named by Name that is not there.
  if (!set && named && !names.some((item) => lower(item) === lower(named[1])))
    throw notFound(`Could not find an option set with specified name: ${named[1]}`);
  if (!set) throw missingDefinition('OptionSetMetadataBase', key);

  return set;
}

// The global set a field is bound to (canonical: globalOptionSet, or columnMetadata.optionSet with isGlobal).
const boundSetOf = (field) =>
  field.globalOptionSet ??
  (field.columnMetadata?.optionSet?.isGlobal ? field.columnMetadata.optionSet.name : undefined);

// Every [table, column] bound to a global set.
export function boundFields(api, setName) {
  return Object.entries(mappings(api)).flatMap(([logical, table]) =>
    Object.entries(table.fields ?? {})
      .filter(([, field]) => lower(boundSetOf(field)) === lower(setName))
      .map(([attr]) => [logical, attr]),
  );
}

// The Solution and standard columns bound to a global set: their definition is not on the mapping.
const declaredFields = (api, setName) =>
  Object.keys(mappings(api)).flatMap((logical) =>
    Object.entries(api.store.platformFields?.(logical) ?? {})
      .filter(([, field]) => field.optionSetType === 'global' && lower(field.optionSetName) === lower(setName))
      .map(([attr]) => [logical, attr]),
  );

/** Every [table, column] bound to a global choice, whatever defines the column. */
export const choiceColumns = (api, setName) =>
  [
    ...new Map(
      [...boundFields(api, setName), ...declaredFields(api, setName)].map((column) => [column.join('.'), column]),
    ),
  ].map(([, column]) => column);

// imported: a Solution import keeps the name its source gives a set.
export function createGlobalSet(api, body, { imported = false } = {}) {
  const name = requiredText(body.Name, 'Name');
  // A choice that the standard catalogue or a Solution source declares is taken too, by name, whatever the case. An import
  // brings its own definition of a Solution's choice.
  const taken = imported ? Object.keys(standardGlobalOptionSets()) : [...declaredSets(api).keys()];
  if (findSet(api, name) || taken.some((set) => lower(set) === lower(name)))
    throw new DataError(
      `The schema name ${name} for type OptionSet is not unique. An ${name} with same name already exists.`,
      400,
      'InvalidRequest',
      { innerCode: '0x80044363' }, // live cov6-operations 1797653526063 r6-global-choice-create-refusals.rerun
    );
  if (!imported && !SCHEMA_NAME.test(name)) throw schemaNameError(name, 'OptionSet');
  if (body.OptionSetType !== undefined && lower(body.OptionSetType) !== 'picklist') {
    throw bad('Only Picklist global option sets are supported.');
  }
  // The options of a set the Web API creates have an empty external value (live cov3-operations-defs 1797639826792
  // r3-def-put-global-choice-existing.read); a Solution's keep what their source gives.
  const options = optionsFrom(body.Options ?? []).map((option) =>
    imported ? option : { ...option, externalValue: '' },
  );
  const replaces = deletedChoices(api).includes(lower(name)); // a deleted choice its source still declares
  globalSets(api)[name] = {
    name,
    type: 'picklist',
    displayLabels: labelsOf(body.DisplayName),
    descriptionLabels: labelsOf(body.Description),
    options,
    ...(replaces ? { edited: true } : {}),
  };
  if (replaces)
    api.store.state.dataverse.deletedChoices = deletedChoices(api).filter((deleted) => deleted !== lower(name));
  logMetadataChange(api, 'add', 'optionset', name);
  return globalId(api, name);
}

function updateGlobalSet(api, c, key) {
  const set = setByKey(api, key);
  const body = c.body ?? {};
  const merge = mergeLabelsHeader(c);
  // A rename is refused (live cov6-operations 1797653526063 r6-global-choice-create-refusals.rename).
  if (body.Name && lower(body.Name) !== lower(set.name))
    throw new DataError(
      `Cannot Update Option set- Name:${body.Name}, Id: ${globalId(api, set.name)} because Option set name (${body.Name}) doesn't match with the one stored in DB (${set.name}).`,
      400,
      'InvalidRequest',
      { innerCode: '0x80048403' },
    );
  if (body.OptionSetType !== undefined && lower(body.OptionSetType) !== 'picklist')
    throw bad('OptionSetType cannot change.');
  // Only base properties are updated. Options are not part of OptionSetMetadataBase; the option actions change them.
  if (body.DisplayName) set.displayLabels = mergedLabels(set.displayLabels, body.DisplayName, merge);
  if (body.Description) set.descriptionLabels = mergedLabels(set.descriptionLabels, body.Description, merge);
  logMetadataChange(api, 'change', 'optionset', set.name);
  return { status: 204 };
}

// Refusals: CannotDeleteOptionSet, InvalidDeleteOnProtectedComponent and CannotDeleteInUseComponent of Learn's web service
// error codes. That a system choice is refused with the first one is inferred from its text.
function deleteGlobalSet(api, key) {
  const { name } = setByKey(api, key);
  const refuse = (message, innerCode) => new DataError(message, 400, 'InvalidRequest', { innerCode });
  if (Object.values(standardGlobalOptionSets()).some((set) => lower(set.name) === lower(name)))
    throw refuse('The selected OptionSet cannot be deleted', '0x80048404');
  assertNotManaged(api, 'optionset', name, null, name);
  const declared = declaredSets(api).get(lower(name));
  const owner = (schemaOfApi(api)?.layers ?? []).find(
    (layer) =>
      String(layer.managed) === '1' &&
      (declared?.sources ?? [declared?.source]).some((file) => file && inSource(file, layer)),
  );
  if (owner) throw managedDeletion('OptionSet', name, owner.solution);
  const users = choiceColumns(api, name);
  if (users.length)
    throw refuse(
      `The OptionSet(${globalId(api, name)}) component cannot be deleted because it is referenced by ${users.length} other components. For a list of referenced components, use the RetrieveDependenciesForDeleteRequest.`,
      '0x8004F01F',
    );
  dropGlobalSet(api, name);
  if (declared) api.store.state.dataverse.deletedChoices = [...deletedChoices(api), lower(name)];
  return { status: 204 };
}

// Removes a global option set with no guard: the caller has checked that no column is bound to it.
export function dropGlobalSet(api, name) {
  delete globalSets(api)[name];
  logMetadataChange(api, 'delete', 'optionset', name);
}

// Option values: a requested value must be unused; a null value takes the next value after the list's highest.
function assignValue(list, requested) {
  if (requested == null) return Math.max(FIRST_VALUE - 1, ...list.map((o) => o.value)) + 1;
  const value = Number(requested);
  if (!Number.isInteger(value)) throw bad('Value must be an integer.');
  if (list.some((o) => o.value === value)) throw bad(`Option value ${value} already exists.`);
  return value;
}

// One option in the canonical shape: { value, label, labels, descriptionLabels, color }.
export function optionFrom(item, value, extra = {}) {
  return {
    value,
    label: textOf(item.Label) ?? String(value),
    labels: labelsOf(item.Label),
    descriptionLabels: labelsOf(item.Description),
    color: item.Color ?? null,
    ...extra,
  };
}

/** The option list of a create body: each item's value must be free, and a missing one takes the next value. */
export function optionsFrom(items) {
  const options = [];
  if (!Array.isArray(items) || items.some((item) => item === null || typeof item !== 'object'))
    throw bad('Options must be a collection of options.');
  for (const item of items) options.push(optionFrom(item, assignValue(options, item.Value)));
  return options;
}

// The option list a choice action edits: a global set, or a local column (picklist, status or state).
function choiceHolder(api, body, types) {
  if (body.OptionSetName && types.includes('picklist')) {
    const set = writableSet(api, body.OptionSetName);
    if (!set) throw missing(`Global option set ${body.OptionSetName}`);
    return { holder: set, key: 'options', users: choiceColumns(api, set.name) };
  }
  const logical = lower(requiredText(body.EntityLogicalName, 'EntityLogicalName'));
  const table = tableOf(api, logical);
  const attr = lower(requiredText(body.AttributeLogicalName, 'AttributeLogicalName'));
  const own = Object.hasOwn(table.fields ?? {}, attr) ? table.fields[attr] : undefined;
  const field = servedField(api, logical, attr);
  if (!field) throw missing(`Attribute ${logical}.${attr}`);
  const type = lower(field.dataverseType);
  if (!types.includes(type)) throw bad(`${attr} is not a ${types.join(' or ')} column.`);
  const users = [[logical, attr]];
  if (boundSetOf(field) || field.optionSetType === 'global')
    throw bad(`${attr} uses a global choice; change it with OptionSetName.`);
  if (isCreatedColumn(own) && own.columnMetadata.optionSet)
    return { holder: own.columnMetadata.optionSet, key: 'options', users };
  return { holder: editedOptionsOf(api, logical, attr, field, OPTION_LIST[type]), key: OPTION_LIST[type], users };
}

// The definition the organization serves: a Solution or standard column keeps its options there, not on the mapping.
function servedField(api, logical, attr) {
  const own = mappings(api)[logical]?.fields ?? {};
  const served = api.store.platformFields?.(logical) ?? {};
  return [served, own].find((fields) => Object.hasOwn(fields, attr))?.[attr];
}

// A column the metadata API created carries this origin pair; its definition is the API's to change.
const isCreatedColumn = (field) =>
  field?.columnMetadata?.isManaged === false && field.columnMetadata.isCustomizable === true;

// The edited option list of a column whose definition comes from a Solution, the standard tables or the table itself
// (status and status reason): the first edit starts from the list the column has.
function editedOptionsOf(api, logical, attr, field, key) {
  const { state } = api.store;
  state.dataverse ??= {};
  state.dataverse.editedOptions ??= {};
  const table = (state.dataverse.editedOptions[logical] ??= {});
  table[attr] ??= { [key]: copyOptions(field, key) };
  return table[attr];
}

// The definitions that hold a copy of an edited list: the stored column of an API-created one, the mapping otherwise.
function applyChoice(api, logical, attr) {
  const { state } = api.store;
  const table = mappings(api)[logical];
  const field = table.fields?.[attr];
  if (isCreatedColumn(field)) {
    const bucket = state.dataverse?.customColumns?.[logical];
    if (bucket?.[attr]) bucket[attr] = structuredClone(field);
    return;
  }
  const edit = state.dataverse.editedOptions[logical][attr];
  table.editedOptions = { ...table.editedOptions, [attr]: structuredClone(edit) };
  for (const [key, list] of Object.entries(edit))
    if (Array.isArray(field?.[key])) table.fields[attr] = { ...field, [key]: structuredClone(list) };
  if (attr === 'statecode') applyStateDefaults(table, edit.states);
}

// The change log entry for an option action: the global set, or the local column the action edits.
function logChoice(api, body) {
  if (body.OptionSetName) logMetadataChange(api, 'change', 'optionset', findSet(api, body.OptionSetName).name);
  else {
    const logical = lower(body.EntityLogicalName).trim();
    const attr = lower(body.AttributeLogicalName).trim();
    applyChoice(api, logical, attr);
    logMetadataChange(api, 'change', 'attribute', logical, attr);
  }
}

// ---- Options a solution import brings to a choice that exists. The managed layer keeps its options, and the layer record the
// list the choice had before its first layer (base): removing a layer takes back what nothing below it has.
const LIST_TYPES = ['picklist', 'multiselectpicklist', 'status', 'state'];
const choiceBody = ({ kind, logical, name }) =>
  kind === 'optionset' ? { OptionSetName: logical } : { EntityLogicalName: logical, AttributeLogicalName: name };

/** The options of a choice, status or status reason column with a list of its own, else null. */
export function localOptions(api, logical, name) {
  const own = lower(mappings(api)[logical]?.fields?.[name]?.dataverseType);
  if (own && !LIST_TYPES.includes(own)) return null;
  const field = servedField(api, logical, name);
  const type = lower(field?.dataverseType);
  if (!LIST_TYPES.includes(type) || boundSetOf(field) || field.optionSetType === 'global') return null;
  return copyOptions(withEditedOptions(mappings(api)[logical], name, field), OPTION_LIST[type]);
}

/**
 * Brings an import's options to a choice: new ones are added, the ones it has are replaced only with replace, and none is
 * deleted. before is the list it had, when the import has already replaced the column. The options that only the organization
 * has go last, or first with `last` (a managed import over an unmanaged choice, recorded). Returns what the managed layer keeps.
 */
export function addImportedOptions(api, component, options, { before, replace, last = false }) {
  const { logical } = component;
  const pristine =
    component.kind === 'optionset' && !findSet(api, logical)?.edited && declaredSets(api).has(lower(logical));
  const body = choiceBody(component);
  const { holder, key } = choiceHolder(api, body, LIST_TYPES);
  const base = before ?? structuredClone(holder[key] ?? []);
  const known = new Map(base.map((option) => [option.value, option]));
  const own = options.map((option) =>
    known.has(option.value) && !replace
      ? known.get(option.value)
      : { ...known.get(option.value), ...option, label: pickLabel(option.labels) ?? String(option.value) },
  );
  const values = new Set(own.map((option) => option.value));
  const others = base.filter((option) => !values.has(option.value));
  const replaced = last ? [...others, ...own] : [...own, ...others];
  const list = replace ? replaced : [...base, ...own.filter((option) => !known.has(option.value))];
  if (!isDeepStrictEqual(list, holder[key])) {
    holder[key] = structuredClone(list);
    logChoice(api, body);
  } else if (pristine) delete globalSets(api)[holder.name];
  else if (component.kind === 'attribute' && !mappings(api)[logical].editedOptions?.[component.name])
    delete api.store.state.dataverse.editedOptions?.[logical]?.[component.name]; // nothing changed
  return { base, options: structuredClone(own), pristine };
}

/** Takes the options of removed managed layers (gone) out of a choice, unless a layer that stays or the base has them. */
export function takeBackOptions(api, layer, gone) {
  const removed = new Map(gone.flatMap((entry) => entry.options ?? []).map((option) => [option.value, option]));
  const { kind, logical, name } = layer;
  const exists =
    kind === 'optionset'
      ? findSet(api, logical) || declaredSets(api).has(lower(logical))
      : kind === 'attribute' && localOptions(api, logical, name);
  if (!removed.size || !exists) return;
  const customized = activeOnTop(api, layer);
  if (layer.pristine && !layer.stack.length && !customized) {
    delete globalSets(api)[findSet(api, logical)?.name]; // the choice is served from its source again
    logMetadataChange(api, 'change', 'optionset', logical);
    return;
  }
  const below = new Map(
    [layer.base ?? [], ...layer.stack.map((entry) => entry.options ?? [])]
      .flat()
      .map((option) => [option.value, option]),
  );
  const body = choiceBody(layer);
  const { holder, key } = choiceHolder(api, body, LIST_TYPES);
  holder[key] = (holder[key] ?? [])
    .filter((option) => !removed.has(option.value) || below.has(option.value))
    .map((option) =>
      isDeepStrictEqual(option, removed.get(option.value)) ? structuredClone(below.get(option.value)) : option,
    );
  logChoice(api, body);
  if (!customized) layer.seq = lastMetadataSeq(api);
}

function findOption(list, value) {
  const wanted = Number(requiredText(value, 'Value'));
  const option = list.find((o) => o.value === wanted);
  if (!option) throw missing(`Option ${wanted}`);
  return option;
}

function applyLabels(option, body, merge) {
  if (body.Label != null) {
    option.label = textOf(body.Label) ?? option.label;
    option.labels = mergedLabels(option.labels, body.Label, merge);
  }
  if (body.Description != null)
    option.descriptionLabels = mergedLabels(option.descriptionLabels, body.Description, merge);
  if (body.Color !== undefined) option.color = body.Color;
}

const newValueBody = (c, name, value) => ({
  '@odata.context': contextUrl(c.origin, c.version, `Microsoft.Dynamics.CRM.${name}Response`),
  NewOptionValue: value,
});

function insertOption(api, c) {
  const body = c.body ?? {};
  const { holder, key } = choiceHolder(api, body, ['picklist']);
  const list = (holder[key] ??= []);
  const value = assignValue(list, body.Value);
  list.push(optionFrom(body, value));
  logChoice(api, body);
  return { status: 200, body: newValueBody(c, 'InsertOptionValue', value) };
}

function updateOption(api, c) {
  const body = c.body ?? {};
  const { holder, key } = choiceHolder(api, body, ['picklist']);
  applyLabels(findOption(holder[key] ?? [], body.Value), body, mergesLabels(c, body));
  logChoice(api, body);
  return { status: 204 };
}

// A stored choice value: a number, a comma-separated text, or a list (multi-select).
function storesValue(stored, value) {
  if (stored == null) return false;
  const parts = Array.isArray(stored) ? stored : String(stored).split(',');
  return parts.some((part) => String(part).trim() !== '' && Number(part) === value);
}

function deleteOption(api, c) {
  const body = c.body ?? {};
  const { holder, key, users } = choiceHolder(api, body, ['picklist']);
  const list = holder[key] ?? [];
  const option = findOption(list, body.Value);
  for (const [logical, attr] of users) {
    for (const row of api.store.state.tables?.[logical] ?? []) {
      if (storesValue(row[attr], option.value)) throw bad(`Option ${option.value} is used by ${logical}.${attr}.`);
    }
  }
  list.splice(list.indexOf(option), 1);
  logChoice(api, body);
  return { status: 204 };
}

function orderOptions(api, c) {
  const body = c.body ?? {};
  const { holder, key } = choiceHolder(api, body, ['picklist']);
  const list = holder[key] ?? [];
  const order = Array.isArray(body.Values) ? body.Values.map(Number) : null;
  // Assumed: the order must name every option value exactly once.
  if (
    !order ||
    order.length !== list.length ||
    new Set(order).size !== order.length ||
    order.some((v) => !list.some((o) => o.value === v))
  ) {
    throw bad('Values must list every option value once.');
  }
  list.sort((a, b) => order.indexOf(a.value) - order.indexOf(b.value));
  logChoice(api, body);
  return { status: 204 };
}

function insertStatus(api, c) {
  const body = c.body ?? {};
  const { holder, key } = choiceHolder(api, body, ['status', 'picklist']);
  const state = Number(body.StateCode);
  if (body.StateCode == null || !Number.isInteger(state) || state < 0) throw bad('StateCode must be a state code.');
  const list = (holder[key] ??= []);
  const value = assignValue(list, body.Value);
  list.push(optionFrom(body, value, { state }));
  logChoice(api, body);
  return { status: 200, body: newValueBody(c, 'InsertStatusValue', value) };
}

function updateState(api, c) {
  const body = c.body ?? {};
  const { holder, key } = choiceHolder(api, body, ['state']);
  const option = findOption(holder[key] ?? [], body.Value);
  applyLabels(option, body, mergesLabels(c, body));
  if (body.DefaultStatusCode != null) option.defaultStatus = Number(body.DefaultStatusCode);
  logChoice(api, body);
  return { status: 204 };
}

// Privilege for a relationship or global set write, by HTTP method.
const privilegeOf = (method) =>
  ({ POST: 'prvCreateAttribute', PUT: 'prvWriteAttribute', DELETE: 'prvDeleteAttribute' })[method];

function runMetadataWrite(api, c, privilege, fn) {
  requireMetadataPrivilege(api, c, privilege, 'attribute');
  return api.change(() => api.store.transact(() => withSolutionMembership(api, solutionHeadersOf(c), () => fn(c))));
}

/** Routes for api.addRoute: RelationshipDefinitions and GlobalOptionSetDefinitions writes. */
export function metadataWriteRoutes(api) {
  const is = (set, keyed) => (pathname, method) => {
    const m = ROUTE.exec(pathname);
    if (!m || m[1].toLowerCase() !== set.toLowerCase()) return false;
    return (keyed ? m[2] !== undefined : m[2] === undefined) && (keyed ? ['PUT', 'DELETE'] : ['POST']).includes(method);
  };
  const keyOf = (c) => {
    const key = ROUTE.exec(pathOf(c))?.[2] ?? '';
    try {
      return decodeURIComponent(key);
    } catch {
      throw bad(`The key ${key} is not valid percent-encoded text.`);
    }
  };
  const run = (fn) => async (c) => echoedDefinition(c, await runMetadataWrite(api, c, privilegeOf(c.method), fn));

  return [
    { match: is('RelationshipDefinitions', false), handle: run((c) => relationshipCreate(api, c)) },
    {
      match: is('RelationshipDefinitions', true),
      handle: run((c) =>
        c.method === 'PUT' ? updateRelationship(api, c, keyOf(c)) : deleteRelationship(api, keyOf(c)),
      ),
    },
    {
      match: is('GlobalOptionSetDefinitions', false),
      handle: run((c) => createdDefinition(c, 'GlobalOptionSetDefinitions', createGlobalSet(api, c.body ?? {}))),
    },
    {
      match: is('GlobalOptionSetDefinitions', true),
      handle: run((c) => (c.method === 'PUT' ? updateGlobalSet(api, c, keyOf(c)) : deleteGlobalSet(api, keyOf(c)))),
    },
  ];
}

function relationshipCreate(api, c) {
  const body = c.body ?? {};
  const type = lower(body['@odata.type']);
  let schemaName;
  if (type.endsWith('onetomanyrelationshipmetadata')) schemaName = createOneToMany(api, body, { created: true });
  else if (type.endsWith('manytomanyrelationshipmetadata')) schemaName = createManyToMany(api, body);
  else
    throw bad(
      'RelationshipDefinitions needs a OneToManyRelationshipMetadata or ManyToManyRelationshipMetadata @odata.type.',
    );
  return createdDefinition(c, 'RelationshipDefinitions', relationshipId(api, schemaName));
}

// These actions name the solution in a parameter of their own (Learn "InsertOptionValue Action", SolutionUniqueName).
const withSolutionParameter = (c) =>
  c.body?.SolutionUniqueName
    ? { ...c, headers: { ...c.headers, 'mscrm.solutionuniquename': c.body.SolutionUniqueName } }
    : c;

/** Operations for the registry: unbound actions. Each checks its privilege, then runs in one store transaction. */
export function metadataWriteOperations(api) {
  const op = (name, privilege, fn) => ({
    name,
    kind: 'action',
    binding: 'unbound',
    handle: async (c) => runMetadataWrite(api, withSolutionParameter(c), privilege, fn),
  });
  return [
    op('CreateCustomerRelationships', 'prvCreateAttribute', (c) => ({
      status: 200,
      body: {
        '@odata.context': contextUrl(c.origin, c.version, 'Microsoft.Dynamics.CRM.CreateCustomerRelationshipsResponse'),
        ...createCustomerRelationships(api, c.body ?? {}),
      },
    })),
    op('CreatePolymorphicLookupAttribute', 'prvCreateAttribute', (c) => ({
      status: 200,
      body: {
        '@odata.context': contextUrl(
          c.origin,
          c.version,
          'Microsoft.Dynamics.CRM.CreatePolymorphicLookupAttributeResponse',
        ),
        ...createPolymorphic(api, c.body ?? {}),
      },
    })),
    op('InsertOptionValue', 'prvWriteAttribute', (c) => insertOption(api, c)),
    op('UpdateOptionValue', 'prvWriteAttribute', (c) => updateOption(api, c)),
    op('DeleteOptionValue', 'prvWriteAttribute', (c) => deleteOption(api, c)),
    op('OrderOption', 'prvWriteAttribute', (c) => orderOptions(api, c)),
    op('InsertStatusValue', 'prvWriteAttribute', (c) => insertStatus(api, c)),
    op('UpdateStateValue', 'prvWriteAttribute', (c) => updateState(api, c)),
  ];
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
export function describe() {
  return {
    name: 'dataverse-metadata-relationships',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    reason: 'Relationship, lookup and option set metadata writes, each in one store transaction under its privilege.',
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}
