// Inert solution payloads. The archive supplies metadata and opaque bytes, never
// executable application code. Component codes follow the solutioncomponent table:
// https://learn.microsoft.com/power-apps/developer/data-platform/reference/entities/solutioncomponent
import { createHash } from 'node:crypto';
import { systemIds } from './runtime-clock.mjs';
import { isDeepStrictEqual } from 'node:util';
import {
  parseSolutionXml,
  child,
  childText,
  describedIn,
  descendants,
  labelsOf,
  pickLabel,
  serializeXml,
} from './solution-xml.mjs';
import { nextRowVersion } from './dataverse-changes.mjs';
import { isFormDifferential, mergeFormLayers, stackedFormLayers } from './form-layers.mjs';
import { dropUnpublished, unpublishedVersion } from './dataverse-unpublished.mjs';
import { organizationRecord } from './organization-context.mjs';
import { wholeTableOf } from './solution-whole-tables.mjs';
import { sourceRecordId } from './source-record-id.mjs';
import { cloneStateData } from './state-clone.mjs';
import {
  presentMaskingFiles,
  securityDocument,
  writeLocalized,
  writePresentSecurity,
} from './solution-security-export.mjs';

const lower = (value) => String(value ?? '').toLowerCase();
const guid = (value) => lower(value).replace(/[{}]/g, '');
const validId = (value) => /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(value);
const nodes = (root, name) => (root.name === name ? [root] : descendants(root, name));
const value = (node, ...names) =>
  names.map((name) => childText(node, name) ?? node.attrs?.[name]).find((v) => v !== undefined);
const xmlOf = (node) => {
  if (!node) return '';
  if (node.children.length) return node.children.map(serializeXml).join('');
  return node.text.trim();
};
// The managed properties an exported component declares (1 or 0); a missing one has the value a new component gets.
const managedFlags = (node, { hidden = false } = {}) => ({
  iscustomizable: value(node, 'IsCustomizable') !== '0',
  canbedeleted: value(node, 'CanBeDeleted') !== '0',
  ...(hidden ? { ishidden: value(node, 'IsHidden') === '1' } : {}),
  componentstate: 0,
});
/** The ids of the managed solutions. */
export const managedSolutionIds = (state) =>
  new Set((state.tables.solution ?? []).filter((row) => row.ismanaged === true).map((row) => guid(row.solutionid)));

export const PAYLOAD_COMPONENTS = Object.freeze({
  systemform: 60,
  savedquery: 26,
  workflow: 29,
  sitemap: 62,
  appmodule: 80,
  webresource: 61,
  key: 14,
});
export function ensureSolutionComponentMapping(state, component, definitionOf) {
  const table = component.logical,
    definition = definitionOf?.(table);
  const existing = state.mappings[table];
  if (!definition && !existing) throw new Error(`A public table definition is required for ${table}.`);
  const idColumn = definition?.primaryIdAttribute ?? existing.idColumn;
  const mapping = (state.mappings[table] ??= {
    logicalName: table,
    entitySet: definition.entitySet,
    idColumn,
    nameColumn: definition.primaryNameAttribute,
    ownership: definition.ownershipType,
    tableType: definition.tableType,
    dataverseOnly: true,
    userConfigured: true,
    relationships: {},
    fields: Object.fromEntries(
      Object.entries(definition.attributes ?? {}).map(([name, field]) => [name, { dataverseType: field.type }]),
    ),
  });
  mapping.ownership ??= definition?.ownershipType;
  mapping.fields ??= {};
  mapping.fields[idColumn] ??= { dataverseType: 'uniqueidentifier' };
  for (const [name, value] of Object.entries(component.row)) {
    let dataverseType;
    if (/(?:xml|xaml)$/.test(name)) dataverseType = 'memo';
    else if (typeof value === 'boolean') dataverseType = 'bit';
    else if (typeof value === 'number') dataverseType = 'int';
    else dataverseType = 'nvarchar';
    mapping.fields[name] ??= { dataverseType };
  }
  return mapping;
}

function appModuleId(node) {
  const name = value(node, 'UniqueName', 'uniquename');
  return guid(value(node, 'AppModuleId', 'appmoduleid')) || (name ? sourceRecordId('appmodule', name) : '');
}

function appendAppModules(root, out, add, title, described) {
  for (const node of [...nodes(root, 'AppModule'), ...nodes(root, 'appmodule')]) {
    const appId = appModuleId(node);
    add(
      'appmodule',
      appId,
      {
        uniquename: value(node, 'UniqueName', 'uniquename'),
        name: title(node),
        ...described(node),
        appmodulexml: serializeXml(node),
        ...(validId(guid(value(node, 'AppModuleIdUnique', 'appmoduleidunique')))
          ? { appmoduleidunique: guid(value(node, 'AppModuleIdUnique', 'appmoduleidunique')) }
          : {}),
      },
      undefined,
      labelsOf(child(node, 'LocalizedNames')),
    );
    const app = out.findLast((component) => component.kind === 'appmodule' && component.id === appId);
    if (app)
      app.members = [...descendants(node, 'AppModuleComponent'), ...descendants(node, 'appmodulecomponent')].map(
        (member) => ({
          type: Number(member.attrs.type ?? member.attrs.componenttype),
          objectId: guid(member.attrs.id ?? member.attrs.objectid),
          entity: lower(member.attrs.schemaName ?? member.attrs.logicalname),
          id: guid(member.attrs.appmodulecomponentid ?? value(member, 'AppModuleComponentId')),
        }),
      );
  }
}

function appendSiteMaps(root, add, title) {
  for (const node of nodes(root, 'AppModuleSiteMap')) {
    const mapName = value(node, 'AppModuleUniqueName', 'SiteMapUniqueName', 'UniqueName');
    add(
      'sitemap',
      value(node, 'SiteMapId', 'SiteMapIdUnique', 'sitemapid') || (mapName ? sourceRecordId('sitemap', mapName) : ''),
      {
        sitemapxml: serializeXml(node),
        appmoduleuniquename: mapName,
        appmoduleid: guid(value(node, 'AppModuleId')),
        name: title(node),
        sitemapname: title(node),
        sitemapnameunique: mapName,
      },
      undefined,
      labelsOf(child(node, 'LocalizedNames')),
    );
  }
}

function solutionEntityContainers(root, name, entityDir, enclosingEntity) {
  const entities = nodes(root, 'Entity');
  return entities.length
    ? entities.map((node) => ({
        node,
        entity: lower(
          value(child(child(node, 'EntityInfo'), 'entity') ?? node, 'Name') ||
            child(node, 'Name')?.attrs.OriginalName ||
            childText(node, 'Name'),
        ),
      }))
    : [{ node: root, entity: lower(enclosingEntity ?? entityDir ?? /(?:^|\/)Entities\/([^/]+)\//i.exec(name)?.[1]) }];
}

const viewRoleConditions = (node) => child(node, 'roledisplayconditionsxml') ?? child(node, 'RoleDisplayConditionsXml');

function appendEntityComponents(containers, add, title, described) {
  for (const { node: container, entity } of containers) {
    for (const node of nodes(container, 'systemform'))
      add(
        'systemform',
        value(node, 'formid', 'FormId'),
        {
          formid: guid(value(node, 'formid', 'FormId')),
          name: title(node),
          ...described(node),
          objecttypecode: entity,
          formxml: child(node, 'form') ? serializeXml(child(node, 'form')) : childText(node, 'formxml'),
          type: Number(value(node, 'type') ?? 2),
          formactivationstate: Number(value(node, 'FormActivationState') ?? 1),
          ...managedFlags(node),
        },
        entity,
        labelsOf(child(node, 'LocalizedNames')),
      );
    for (const node of nodes(container, 'savedquery')) {
      const conditions = viewRoleConditions(node);
      add(
        'savedquery',
        value(node, 'savedqueryid'),
        {
          name: title(node),
          ...described(node),
          returnedtypecode: entity,
          fetchxml: xmlOf(child(node, 'fetchxml')),
          layoutxml: xmlOf(child(node, 'layoutxml')),
          ...(conditions && { roledisplayconditionsxml: xmlOf(conditions) }),
          querytype: Number(value(node, 'querytype') ?? 0),
          isdefault: value(node, 'isdefault') === '1',
          ...managedFlags(node),
        },
        entity,
        labelsOf(child(node, 'LocalizedNames')),
      );
    }
  }
}

function appendWorkflowComponents(root, add, title, described) {
  for (const node of [...nodes(root, 'Workflow'), ...nodes(root, 'workflow')])
    add(
      'workflow',
      value(node, 'WorkflowId', 'workflowid'),
      {
        name: title(node),
        ...described(node),
        primaryentity: lower(value(node, 'PrimaryEntity', 'primaryentity')),
        xaml: xmlOf(child(node, 'Xaml') ?? child(node, 'xaml')),
        category: Number(value(node, 'Category', 'category') ?? 0),
        type: Number(value(node, 'Type', 'type') ?? 1),
        // Imported definitions are preserved. Activation/execution still uses the
        // supported workflow interpreter; arbitrary opaque XAML is not executable.
        statecode: 0,
        statuscode: 1,
      },
      undefined,
      labelsOf(child(node, 'LocalizedNames')),
    );
}

function appendWebResources(root, add, described) {
  for (const node of [...nodes(root, 'WebResource'), ...nodes(root, 'webresource')])
    add('webresource', value(node, 'WebResourceId', 'webresourceid'), {
      name: value(node, 'Name', 'name'),
      displayname: value(node, 'DisplayName', 'displayname'),
      ...described(node),
      webresourcetype: Number(value(node, 'WebResourceType', 'webresourcetype') ?? 0),
      ...managedFlags(node, { hidden: true }),
    });
}

/** Source-defined records; an app without an exported GUID uses its stable local identity. */
export function solutionDocumentComponents(xml, { name = '', entityDir, entity: enclosingEntity, lcid = 1033 } = {}) {
  const root = typeof xml === 'string' ? parseSolutionXml(xml) : xml;
  const out = [];
  const add = (kind, id, row, entity, labels) => {
    id = guid(id);
    if (!validId(id)) return;
    out.push({
      kind,
      id,
      type: PAYLOAD_COMPONENTS[kind],
      logical: kind,
      name: id,
      entity,
      ...(labels ? { labels } : {}),
      row: { ...row, [kind === 'systemform' ? 'formid' : `${kind}id`]: id },
    });
  };
  const title = (node) => pickLabel(labelsOf(child(node, 'LocalizedNames')), lcid) ?? value(node, 'Name', 'name') ?? '';
  const described = (node) => describedIn(node, lcid);
  appendAppModules(root, out, add, title, described);
  appendSiteMaps(root, add, title);
  appendEntityComponents(solutionEntityContainers(root, name, entityDir, enclosingEntity), add, title, described);
  appendWorkflowComponents(root, add, title, described);
  appendWebResources(root, add, described);
  return out;
}

export function payloadComponentsOf(state) {
  return Object.values(state.dataverse?.solutionPayloads ?? {})
    .map((item) => item.component)
    .filter((component) => component.type !== undefined);
}

// App membership row IDs are local RFC 4122 v5 identifiers, not claimed native
// installation IDs. Object references retain exported IDs as private provenance.
const memberId = (namespace, name) => {
  const bytes = createHash('sha1') // NOSONAR: non-security hash used for identity or checksums
    .update(Buffer.from(namespace.replaceAll('-', ''), 'hex'))
    .update(name)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
};

function solutionMemberIndexes(components, state) {
  const componentIds = new Set(),
    siteMaps = new Map(),
    tableIds = new Map();
  for (const component of components) {
    componentIds.add(`${component.logical}/${component.id}`);
    if (component.kind === 'sitemap') {
      const name = lower(component.row.appmoduleuniquename);
      if (!siteMaps.has(name)) siteMaps.set(name, component.id);
    }
  }
  const hasRow = (table, id) => {
    if (!tableIds.has(table))
      tableIds.set(
        table,
        new Set(
          (state.tables?.[table] ?? []).map((row) => guid(row[table === 'systemform' ? 'formid' : `${table}id`])),
        ),
      );
    return tableIds.get(table).has(id);
  };
  return { componentIds, siteMaps, hasRow };
}

function solutionMemberObjectId(member, state, indexes, entityId) {
  let objectId = member.objectId;
  if (member.type === 1) {
    if (!member.entity || !Object.hasOwn(state.mappings ?? {}, member.entity)) return null;
    objectId = entityId?.(member.entity, state) ?? objectId;
  } else {
    const table = { 26: 'savedquery', 29: 'workflow', 60: 'systemform', 62: 'sitemap', 61: 'webresource' }[member.type];
    if (member.type === 62 && !validId(objectId) && member.entity) objectId = indexes.siteMaps.get(member.entity);
    if (!table || !validId(objectId)) return null;
    const present = indexes.componentIds.has(`${table}/${objectId}`) || indexes.hasRow(table, objectId);
    if (!present) return null;
  }
  return validId(objectId) ? objectId : null;
}

export function withSolutionAppMembers(components, state, entityId) {
  const out = [...components];
  const indexes = solutionMemberIndexes(components, state);
  for (const app of components.filter((component) => component.kind === 'appmodule')) {
    const appUnique = app.row.appmoduleidunique ?? app.id;
    for (const member of app.members ?? []) {
      const objectId = solutionMemberObjectId(member, state, indexes, entityId);
      if (!objectId) continue;
      const id = validId(member.id) ? member.id : memberId(appUnique, `${member.type}:${objectId}`);
      out.push({
        kind: 'appmodulecomponent',
        logical: 'appmodulecomponent',
        name: id,
        id,
        appId: app.id,
        sourceObjectId: member.objectId,
        row: { appmodulecomponentid: id, appmoduleidunique: appUnique, objectid: objectId, componenttype: member.type },
      });
    }
  }
  return out;
}

// Writes a component row over the one that is there. The table gets a copy, as a layer keeps `written`. A web resource and a
// flow have their content in a file of the import (dataverse-web-resource-content.mjs, solution-record-export.mjs), and the one
// that a write left in the row wins over it.
const FILE_COLUMN = { webresource: 'content', workflow: 'clientdata' };
function writeComponentRow(rows, row, written, { stamp, mapping }) {
  stamp?.(written, mapping, { existing: Boolean(row) });
  if (row) delete row[FILE_COLUMN[mapping.logicalName]];
  if (row) Object.assign(row, written);
  else rows.push(structuredClone(written));
}

function addPayloadMember(membership, solutionId, { id, type }, ids) {
  const isMember = (row) =>
    lower(row.solutionid) === lower(solutionId) && lower(row.objectid) === lower(id) && row.componenttype === type;
  if (type === undefined || membership.some(isMember)) return;
  membership.push({
    solutioncomponentid: ids.uuid(),
    solutionid: solutionId,
    objectid: lower(id),
    componenttype: type,
    rootcomponentbehavior: 0,
    ismetadata: true,
  });
}

const isChangePending = (state, logicalName, id) => unpublishedVersion({ state }, { logicalName }, id) !== undefined;
// Switching a process on or off is no change of its definition, and neither is another owner.
const NO_DEFINITION =
  /^(?:__sim|ismanaged$|componentstate$|publishedon$|versionnumber$|statecode$|statuscode$|activeworkflowid$|owner|owning|(?:created|modified)(?:on|by|onbehalfby)$)/;

// Whether an unmanaged change is on top of what the layers of a component wrote into its row: one of a request, waiting for its
// publish or not, or the definition of an unmanaged solution. A row that no layer wrote belongs to the organization itself.
function isCustomized(state, record, { id, row, managed }) {
  const top = record.layers.at(-1);
  if (!top) return Boolean(record.baseRow);
  if (!top.active || !managed.has(lower(top.solutionId)) || isChangePending(state, record.component.logical, id))
    return true;
  if (top.row.versionnumber === row.versionnumber) return false;
  return Object.keys({ ...top.row, ...row }).some(
    (name) => !NO_DEFINITION.test(name) && !isDeepStrictEqual(row[name] ?? null, top.row[name] ?? null),
  );
}

// Gives every layer that holds a form as changes only the form, and the name, that the layers now below it and its changes add
// up to. Its own definition is kept as `changes`, so a layer that comes, goes or is replaced leaves nothing behind.
function mergeFormRows(record) {
  const base = record.formBelow ?? record.baseRow;
  let stack = base?.formxml ? [base.formxml] : [];
  let name = base?.name;
  for (const layer of record.layers) {
    const { row } = layer;
    if (!layer.changes && isFormDifferential(row.formxml)) layer.changes = { formxml: row.formxml, name: row.name };
    const formxml = layer.changes?.formxml ?? row.formxml;
    if (!formxml) continue;
    stack = stackedFormLayers(stack, formxml);
    if (layer.changes)
      layer.row = { ...row, formxml: mergeFormLayers(stack).xml, name: layer.changes.name || (name ?? '') };
    name = layer.row.name || name;
  }
}

// Puts what a solution says of a component on top of the layers of its row, and answers that layer.
function pushPayloadLayer(state, bag, solutionId, { component, id, row, mapping, taken, managed, overwrite }) {
  const record = (bag[id] ??= {
    component: { ...component, row: undefined },
    baseRow: row ? cloneStateData(row) : null,
    layers: [],
  });
  if (taken === 'unmanaged') {
    // The row goes with the solution that takes it, but a form that holds changes only still lies on its form.
    if (record.baseRow?.formxml) record.formBelow = { formxml: record.baseRow.formxml, name: record.baseRow.name };
    record.baseRow = null;
  }
  // An update leaves an unmanaged change on top, as Dataverse does without `overwrite`.
  const active =
    !row ||
    overwrite ||
    component.given === true ||
    Boolean(taken) ||
    !isCustomized(state, record, { id, row, managed });
  record.layers = record.layers.filter((layer) => lower(layer.solutionId) !== lower(solutionId));
  // A component that a managed solution has stays managed.
  const ismanaged = [{ solutionId }, ...record.layers].some((layer) => managed.has(lower(layer.solutionId)));
  const layer = {
    solutionId,
    row: { ...component.row, [mapping.idColumn]: id, ...(mapping.fields?.ismanaged ? { ismanaged } : {}) },
    active,
  };
  record.layers.push(layer);
  mergeFormRows(record);
  return layer;
}

/**
 * Capture the prior row once, then maintain per-solution definitions for restore. stamp(row, mapping, { existing }) stamps an
 * active layer row. takes(component) tells which row the import, a managed one, takes over (rowOwners in managed-takeover.mjs): its
 * uninstall deletes an `unmanaged` one, and gives a `source` one back. `ids` is the organization's id source (runtime-clock.mjs)
 * for the solutioncomponent rows.
 */
export function applySolutionPayloads(
  state,
  solutionId,
  components,
  { overwrite = false, definitionOf, entityId, stamp, takes = () => '', ids = systemIds } = {},
) {
  state.dataverse ??= {};
  // Replaced, not changed: a metadata memo tells by the object that no payload was added or removed.
  const bag = { ...state.dataverse.solutionPayloads };
  state.dataverse.solutionPayloads = bag;
  const membership = (state.tables.solutioncomponent ??= []);
  const origin = (state.dataverse.componentOrigin ??= {});
  const managed = managedSolutionIds(state);
  for (const component of withSolutionAppMembers(components, state, entityId)) {
    const id = lower(component.id),
      table = component.logical;
    const mapping = ensureSolutionComponentMapping(state, component, definitionOf);
    const idColumn = mapping.idColumn;
    const rows = (state.tables[table] ??= []);
    const row = rows.find((row) => guid(row[idColumn]) === id);
    if (!row) dropUnpublished(state, table, id);
    if (component.member === false) {
      writeComponentRow(rows, row, { ...component.row }, { stamp, mapping });
      continue;
    }
    const taken = row ? takes(component) : '';
    const layer = pushPayloadLayer(state, bag, solutionId, { component, id, row, mapping, taken, managed, overwrite });
    if (layer.active) {
      writeComponentRow(rows, row, layer.row, { stamp, mapping });
      dropUnpublished(state, table, id, component.row);
    }
    if (taken === 'unmanaged' || (!row && !origin[id])) origin[id] = solutionId;
    if (!wholeTableOf(state, organizationRecord(state)?.organizationid, solutionId, component))
      addPayloadMember(membership, solutionId, component, ids);
  }
}

// The row of a component whose solution goes: the one that is there when an unmanaged change is on top, else the definition of
// the layer below. Null deletes it.
function remainingRow(record, row, { customized, managed }) {
  const below = record.layers.findLast((layer) => layer.active)?.row ?? record.baseRow ?? record.layers.at(-1)?.row;
  if (!below) return null;
  if (!row || !customized) return structuredClone(below);
  const hasManaged = record.layers.some((layer) => managed.has(lower(layer.solutionId)));
  return Object.hasOwn(row, 'ismanaged')
    ? { ...row, ismanaged: hasManaged || record.baseRow?.ismanaged === true }
    : row;
}

function forgetDeletedRow(state, table, id) {
  dropUnpublished(state, table, id);
  // The value of a variable goes with its definition, also one that the organization gave it.
  if (table === 'environmentvariabledefinition')
    state.tables.environmentvariablevalue = (state.tables.environmentvariablevalue ?? []).filter(
      (value) => guid(value.environmentvariabledefinitionid?.id ?? value.environmentvariabledefinitionid) !== id,
    );
}

function passOnOrigin(origin, id, layer) {
  if (layer) origin[id] = layer.solutionId;
  else delete origin[id];
}

// The layer on top stays, but its form is another one without the layer that went: another version for its readers.
function versionChangedForm(state, row, restored) {
  if (row?.versionnumber && restored?.versionnumber === row.versionnumber && restored.formxml !== row.formxml)
    restored.versionnumber = nextRowVersion({ state });
}

// Answers the row that keeps an unmanaged change, if there is one.
function removePayloadRecord(state, id, record, removed, bag, managed) {
  if (!record.layers.some((layer) => removed.has(lower(layer.solutionId)))) return undefined;
  const table = record.component.logical,
    idColumn = table === 'systemform' ? 'formid' : `${table}id`;
  const rows = (state.tables[table] ??= []),
    index = rows.findIndex((entry) => guid(entry[idColumn]) === id),
    row = rows[index];
  const customized =
    Boolean(row) && isCustomized(state, record, { id, row, managed: new Set([...managed, ...removed]) });
  record.layers = record.layers.filter((layer) => !removed.has(lower(layer.solutionId)));
  // What a managed solution introduced or took over goes with the last managed one, whatever unmanaged solution has it too.
  const own = removed.has(lower(state.dataverse.componentOrigin?.[id]));
  if (own) record.layers = record.layers.filter((layer) => managed.has(lower(layer.solutionId)));
  mergeFormRows(record);
  const restored = remainingRow(record, row, { customized, managed });
  versionChangedForm(state, row, restored);
  if (index >= 0) rows.splice(index, 1, ...(restored ? [restored] : []));
  else if (restored) rows.push(restored);
  if (index >= 0 && !restored) forgetDeletedRow(state, table, id);
  if (!record.layers.length) delete bag[id];
  if (own) passOnOrigin(state.dataverse.componentOrigin, id, record.layers[0]);
  return customized && restored ? { table, row: restored } : undefined;
}

/** Answers the rows, as { table, row }, that stay with an unmanaged change. */
export function removeSolutionPayloads(state, solutionIds) {
  const removed = new Set([...solutionIds].map(lower));
  if (!state.dataverse?.solutionPayloads) return [];
  const bag = { ...state.dataverse.solutionPayloads };
  state.dataverse.solutionPayloads = bag;
  const managed = managedSolutionIds(state);
  return Object.entries(bag)
    .map(([id, record]) => removePayloadRecord(state, id, record, removed, bag, managed))
    .filter(Boolean);
}

export function reassignSolutionPayloads(state, sourceIds, targetId) {
  const ids = new Set([...sourceIds].map(lower));
  for (const record of Object.values(state.dataverse?.solutionPayloads ?? {}))
    for (const layer of record.layers) if (ids.has(lower(layer.solutionId))) layer.solutionId = targetId;
  for (const [id, owner] of Object.entries(state.dataverse?.componentOrigin ?? {}))
    if (ids.has(lower(owner))) state.dataverse.componentOrigin[id] = targetId;
}

// XML component merge preserves opaque siblings and original column metadata.
// Singleton containers merge recursively; identified components merge by exported
// name/GUID. This is a metadata merge, never a string concatenate of XML roots.
const nodeKey = (node) => {
  const names = {
    Entity: ['Name', 'LogicalName'],
    attribute: ['LogicalName', 'Name'],
    EntityKey: ['LogicalName', 'Name'],
    systemform: ['formid'],
    savedquery: ['savedqueryid'],
    Workflow: ['WorkflowId'],
    AppModule: ['AppModuleId', 'UniqueName'],
    forms: ['type'],
    WebResource: ['WebResourceId', 'Name'],
    CanvasApp: ['Name'],
    CustomControl: ['Name'],
    AppModuleSiteMap: ['SiteMapUniqueName'],
    EntityMap: ['EntitySource'],
    PluginAssembly: ['PluginAssemblyId'],
    SdkMessageProcessingStep: ['SdkMessageProcessingStepId'],
    connectionreference: ['connectionreferencelogicalname'],
  };
  const id =
    (node.name === 'Entity' ? child(child(node, 'EntityInfo'), 'entity')?.attrs.Name : undefined) ??
    (names[node.name] ?? []).map((name) => value(node, name)).find(Boolean) ??
    node.attrs.Name ??
    node.attrs.name ??
    node.attrs.id ??
    node.attrs.Id ??
    node.attrs.languagecode ??
    node.attrs.value;
  return `${node.name}|${lower(id)}`;
};
export const mergeSolutionXml = (earlier, later) => mergeXmlInto(structuredClone(earlier), later);
const OPTION_LISTS = new Set(['options', 'statuses', 'states']);
function repeatedKeys(children, keyOf) {
  const seen = new Set();
  return children.map(keyOf).filter((key) => seen.has(key) || !seen.add(key));
}
function mergeXmlContent(out, later) {
  Object.assign(out.attrs, later.attrs);
  if (!later.text.trim()) return;
  out.text = later.text;
  if (!later.children.length) out.children = [];
}
// current: later has the live definitions, so its option lists are complete.
function mergeXmlInto(out, later, current = false) {
  mergeXmlContent(out, later);
  const keyOf = out.name === 'attribute' ? (node) => node.name : nodeKey; // a column has one option set, named or not
  const known = new Map(out.children.map((node) => [keyOf(node), node]));
  // Elements without an identity of their own (the roles of a relationship, the filters of a view) are replaced together.
  const lists = new Set([out, later].flatMap(({ children }) => repeatedKeys(children, keyOf)));
  const replaced = new Set(later.children.map(keyOf).filter((key) => lists.has(key)));
  if (replaced.size) out.children = out.children.filter((node) => !replaced.has(keyOf(node)));
  for (const node of later.children) {
    const key = keyOf(node);
    if (replaced.has(key)) out.children.push(structuredClone(node));
    else if (known.has(key)) mergeXmlInto(known.get(key), node, current);
    else {
      known.set(key, structuredClone(node));
      out.children.push(known.get(key));
    }
  }
  if (current && OPTION_LISTS.has(out.name)) out.children = later.children.map((node) => known.get(keyOf(node)));
  return out;
}

const putText = (node, name, text) => {
  if (text === undefined || text === null) return;
  const current = child(node, name),
    replacement = { name, attrs: {}, text: String(text), children: [] };
  if (current) node.children[node.children.indexOf(current)] = replacement;
  else node.children.push(replacement);
};
const putXml = (node, name, text, { inner = false } = {}) => {
  if (!text) return;
  const parsed = parseSolutionXml(text),
    current = child(node, name);
  const replacement = inner ? { name, attrs: {}, text: '', children: [parsed] } : parsed;
  if (current) node.children[node.children.indexOf(current)] = replacement;
  else node.children.push(replacement);
};

/** Writes the present members of an app into its element. */
export function reflectAppMembers(node, app, state) {
  const appUnique = guid(app.appmoduleidunique ?? app.appmoduleid);
  const rows = (state.tables?.appmodulecomponent ?? []).filter((row) => guid(row.appmoduleidunique) === appUnique);
  const container = child(node, 'AppModuleComponents') ??
    child(node, 'appmodulecomponents') ?? { name: 'AppModuleComponents', attrs: {}, children: [], text: '' };
  const references = container.children.filter((node) => /^(?:AppModuleComponent|appmodulecomponent)$/.test(node.name));
  const refType = (ref) => Number(ref.attrs.type ?? ref.attrs.componenttype);
  const refEntity = (ref) => lower(ref.attrs.schemaName ?? ref.attrs.logicalname);
  // Import resolves named sitemap references to object IDs. Use that same identity for edits and removals.
  const resolveId = (ref) => {
    const id = guid(ref.attrs.id ?? ref.attrs.objectid);
    if (refType(ref) !== 62 || validId(id) || !refEntity(ref)) return id;
    const sitemap = state.tables?.sitemap?.find((row) => lower(row.appmoduleuniquename) === refEntity(ref));
    return guid(sitemap?.sitemapid);
  };
  const refIds = new Map(references.map((ref) => [ref, resolveId(ref)]));
  const organization = guid(state.dataverse?.organizationId);
  const canonicalEntityId = (entity) =>
    validId(organization) && Object.hasOwn(state.mappings ?? {}, entity)
      ? memberId(organization, `entity:${entity}`)
      : null;
  const matches = (ref, row) =>
    refType(ref) === Number(row.componenttype) &&
    (refIds.get(ref) === guid(row.objectid) ||
      (refType(ref) === 1 && refEntity(ref) && canonicalEntityId(refEntity(ref)) === guid(row.objectid)));
  const known = (ref) => {
    if (refType(ref) === 1) return Boolean(refEntity(ref) && Object.hasOwn(state.mappings ?? {}, refEntity(ref)));
    const table = { 26: 'savedquery', 29: 'workflow', 60: 'systemform', 61: 'webresource', 62: 'sitemap' }[
      refType(ref)
    ];
    const id = refIds.get(ref);
    return Boolean(
      table &&
      (state.dataverse?.solutionPayloads?.[id] ||
        state.dataverse?.sourceSolutionComponents?.baseline?.[`${table}/${id}`] ||
        state.tables?.[table]?.some((row) => guid(row[table === 'systemform' ? 'formid' : `${table}id`]) === id)),
    );
  };
  // Unsupported references retain their original declaration. Only supported,
  // resolved membership is reconstructed; other XML siblings stay untouched.
  container.children = container.children.filter(
    (node) => !references.includes(node) || (!known(node) && !rows.some((row) => matches(node, row))),
  );
  for (const row of rows) {
    const original = references.find((ref) => matches(ref, row));
    const ref = original
      ? structuredClone(original)
      : {
          name: 'AppModuleComponent',
          attrs: { type: String(row.componenttype), id: guid(row.objectid) },
          children: [],
          text: '',
        };
    if (!original && Number(row.componenttype) === 1) {
      const entity = Object.keys(state.mappings ?? {}).find(
        (entity) => canonicalEntityId(entity) === guid(row.objectid),
      );
      if (entity) ref.attrs.schemaName = entity;
    }
    container.children.push(ref);
  }
  if (!node.children.includes(container)) node.children.push(container);
}

/** Export the current metadata record values while retaining opaque XML siblings. */
const payloadShape = {
  systemform: ['systemform', 'formid'],
  savedquery: ['savedquery', 'savedqueryid'],
  AppModule: ['appmodule', 'AppModuleId'],
  appmodule: ['appmodule', 'appmoduleid'],
  AppModuleSiteMap: ['sitemap', 'SiteMapId'],
  Workflow: ['workflow', 'WorkflowId'],
  workflow: ['workflow', 'workflowid'],
};

function reflectPayloadName(node, row) {
  if (row.name === undefined) return;
  const localized = child(node, 'LocalizedNames');
  if (localized) {
    for (const label of localized.children)
      if (label.attrs.description !== undefined) label.attrs.description = row.name;
  } else putText(node, 'Name', row.name);
  if (node.attrs.Name !== undefined) node.attrs.Name = row.name;
}

function reflectViewRoles(node, xml) {
  const conditions = viewRoleConditions(node);
  if (xml === undefined || xmlOf(conditions) === xml) return;
  const name = conditions?.name ?? 'roledisplayconditionsxml';
  if (!xml || conditions?.children.length === 0) putText(node, name, xml ?? '');
  else putXml(node, name, xml, { inner: true });
}

function reflectPayloadFields(node, table, row) {
  if (table === 'systemform') {
    putXml(node, 'form', row.formxml);
    putText(node, 'type', row.type);
    putText(node, 'FormActivationState', row.formactivationstate);
  }
  if (table === 'savedquery') {
    putXml(node, 'fetchxml', row.fetchxml, { inner: true });
    putXml(node, 'layoutxml', row.layoutxml, { inner: true });
    reflectViewRoles(node, row.roledisplayconditionsxml);
    putText(node, 'querytype', row.querytype);
    putText(node, 'isdefault', row.isdefault ? 1 : 0);
  }
  if (table === 'workflow') putText(node, 'Xaml', row.xaml);
}

/** The app site map element with the content of its row: the whole element for an imported map, a SiteMap once it was edited. */
export function siteMapElement(node, xml) {
  const content = parseSolutionXml(xml);
  if (content.name === 'AppModuleSiteMap') return content;
  return { ...node, children: [...node.children.filter((item) => item.name !== 'SiteMap'), content] };
}

function reflectPayloadRow(node, table, row, state) {
  if (table === 'appmodule' && row.appmodulexml) node = parseSolutionXml(row.appmodulexml);
  if (table === 'appmodule') reflectAppMembers(node, row, state);
  if (table === 'sitemap' && row.sitemapxml) node = siteMapElement(node, row.sitemapxml);
  reflectPayloadName(node, row);
  writeLocalized(node, 'Descriptions', 'Description', row.description);
  reflectPayloadFields(node, table, row);
  return node;
}

function reflectPayloadNode(source, state, bag) {
  let node = structuredClone(source);
  const shape = payloadShape[node.name];
  if (shape) {
    const [table, idName] = shape,
      key = table === 'appmodule' ? appModuleId(node) : guid(value(node, idName));
    // A form, view or app of a Solution source has a row of its own; only an edited or deleted one differs from its file.
    const edited = state.dataverse?.sourceSolutionComponents?.overlays?.[`${table}/${key}`] !== undefined;
    if (bag[key] || edited) {
      const row = state.tables?.[table]?.find(
        (row) => guid(row[table === 'systemform' ? 'formid' : `${table}id`]) === key,
      );
      if (!row) return null;
      node = reflectPayloadRow(node, table, row, state);
    }
  }
  node.children = node.children.map((item) => reflectPayloadNode(item, state, bag)).filter(Boolean);
  return node;
}

function reflectSolutionPayloadRows(root, state) {
  const bag = state.dataverse?.solutionPayloads ?? {};
  const visit = (source) => reflectPayloadNode(source, state, bag);
  return visit(root);
}

/** Fold packed/unpacked schema payloads into current schema, retaining assets. */
function isCustomizationSchema(name) {
  return /(?:^|\/)(?:customizations\.xml|Entities\/[^/]+\/Entity\.xml|OptionSets\/[^/]+\.xml|Relationships\/[^/]+\.xml)$/i.test(
    name,
  );
}

function retainNonSchemaEntry(entry, state, retained) {
  if (
    /(?:^|\/)(?:Entities\/.*(?:FormXml|SavedQueries)\/.*|AppModules\/.*|AppModuleSiteMaps\/.*|Workflows\/.*)\.xml$/i.test(
      entry.name,
    )
  ) {
    const source = reflectSolutionPayloadRows(parseSolutionXml(entry.data.toString('utf8')), state);
    if (source) retained.set(lower(entry.name), { ...entry, data: Buffer.from(serializeXml(source)) });
  } else retained.set(lower(entry.name), entry);
}

function filterCustomizationEntities(root, state) {
  const entities = child(root, 'Entities');
  if (!entities) return;
  entities.children = entities.children.filter((node) => {
    const header = child(child(node, 'EntityInfo'), 'entity');
    const logical = lower(header?.attrs.Name ?? childText(node, 'Name'));
    const mapping = state.mappings?.[logical];
    if (!mapping) return false;
    const attributes = child(header, 'attributes');
    if (attributes)
      attributes.children = attributes.children.filter(
        (attribute) =>
          value(attribute, 'IsCustomField') === '0' || // a system column is not deleted, and not on the mapping
          mapping.fields?.[lower(value(attribute, 'LogicalName', 'Name'))],
      );
    const keys = child(header, 'EntityKeys');
    if (keys)
      keys.children = keys.children.filter((key) =>
        (mapping.alternateKeys ?? []).some(
          (current) => lower(current.name) === lower(value(key, 'LogicalName', 'Name')),
        ),
      );
    return true;
  });
}

/**
 * The files of an export. sourceRoot: the customizations of the Solution source the solution was loaded from, and sourceFiles
 * its other files; the entries and changes go on top. solutionId: the solution whose added security components are written too.
 * writeRecords(root, files) writes the component rows that joined it, and answers the files.
 */
export function mergeSolutionCustomizationEntries(
  entries,
  generatedXml,
  state,
  {
    sourceRoot = null,
    sourceFiles = [],
    solutionId = null,
    diagnostic = null,
    writeRecords = (_root, files) => files,
  } = {},
) {
  let root = { name: 'ImportExportXml', attrs: {}, children: [], text: '' };
  const retained = new Map();
  for (const entry of entries) {
    const security = securityDocument(entry);
    if (security) {
      root = mergeSolutionXml(root, security);
      continue;
    }
    const schema = isCustomizationSchema(entry.name);
    if (!schema) {
      retainNonSchemaEntry(entry, state, retained);
      continue;
    }
    const source = parseSolutionXml(entry.data.toString('utf8'));
    let doc = source;
    if (source.name === 'Entity')
      doc = {
        name: 'ImportExportXml',
        attrs: {},
        text: '',
        children: [{ name: 'Entities', attrs: {}, text: '', children: [source] }],
      };
    if (source.name === 'optionset')
      doc = {
        name: 'ImportExportXml',
        attrs: {},
        text: '',
        children: [{ name: 'optionsets', attrs: {}, text: '', children: [source] }],
      };
    if (source.name === 'EntityRelationship')
      doc = {
        name: 'ImportExportXml',
        attrs: {},
        text: '',
        children: [{ name: 'EntityRelationships', attrs: {}, text: '', children: [source] }],
      };
    root = mergeSolutionXml(root, doc);
  }
  mergeXmlInto(root, parseSolutionXml(generatedXml), true);
  filterCustomizationEntities(root, state);
  if (sourceRoot) root = mergeSolutionXml(sourceRoot, root);
  // First the payloads: the content of an imported app is the element of its file, and the row's own columns go on top of it.
  root = reflectSolutionPayloadRows(root, state);
  writePresentSecurity(root, state, solutionId, diagnostic);
  const files = writeRecords(root, [
    ...sourceFiles.filter(({ name }) => !retained.has(lower(name))),
    ...retained.values(),
  ]);
  return [
    ...presentMaskingFiles(files, state, solutionId),
    { name: 'customizations.xml', data: Buffer.from(serializeXml(root)) },
  ];
}
