// Generic offline data generation for Mirage state files. A data pack
// supplies rows through `pack.dataset({ profile, seed, counts })`; this module
// merges them additively (by primary key) into an explicit local state file
// through the runtime's lock, digest and atomic-replace protocol. It never
// contacts a portal or PAC.
import { assertKnownOptions } from './known-options.mjs';
import { assertPathOptions, dataAction } from '../tool-options.mjs';
import { requiredArgument } from './required-argument.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DataStore, validatePlugin } from './data.mjs';
import { commandFacts } from './platform-facts.mjs';
import { grantDatasetPermissions, mergePermissions } from './dataset-permissions.mjs';
import { restoreConfiguredRules } from './permission-source.mjs';
import { assertPermissionList } from './permission-shape.mjs';
import { assertLocalRoles } from './local-permission-roles.mjs';
import { assertDatasetProfile, datasetApplied, datasetVersion, startupDataset } from './startup-dataset.mjs';
import { hostedDatasets } from './startup-profiles.mjs';
import { finishRecordSources } from './record-sources.mjs';
import { ownsRows, patchesRows } from './dataset-collisions.mjs';
import { recordLostColumns } from './dataset-columns.mjs';
import {
  beforePatches,
  dateRecorder,
  isInOrder,
  lookupAvailability,
  orderFor,
  profileOrder,
  projectColumns,
  rekeyClaims,
  stackDatasets,
  suppliedRows,
  targetRows,
  unresolvedPatchedLookups,
  valuesOfDataset,
} from './dataset-layers.mjs';
import {
  changedSince,
  markTemporary,
  roleKey,
  sliceDrift,
  sliceOptions,
  sliceReceipt,
  versionNotes,
} from './dataset-receipt.mjs';
import { accessText, stackAccess } from './dataset-access.mjs';
import {
  beforePatchSteps,
  mappingRecord,
  mergeMappings,
  redefinedMappings,
  settleMappings,
  takeBackMappings,
} from './dataset-mappings.mjs';
import { referencedRows } from './dataset-refresh.mjs';
import { FILE_PACK, readDatasetFile } from './dataset-file.mjs';
import { DATASET_ERRORS, datasetError, nameList, withCopyableFragment, withDatasetCode } from './dataset-error.mjs';
import { assertOfflineState } from './offline-state.mjs';
import { discoverPacks, presetLibrary } from './preset-registry.mjs';
import { resolvePreset } from './presets.mjs';
import { fieldIndexFromMappings, formatViolations, schemaViolations } from './schema-validation.mjs';
import { validatePersonaCatalog, mergePersonaCatalogs } from './persona-catalog.mjs';
import { membershipsForRoles, portalWebRoles } from './permissions.mjs';
import { SITE_MEMBERSHIPS } from './platform-tables.mjs';
import { grantContactRoles, membershipMapping, storeAssignedMemberships } from './site-tables.mjs';
import { activeAlternateKeys, assertDatasetAlternateKeys, snapshotSolutionKeys } from './alternate-key-values.mjs';
import { assertGeneratedKey, refuseRowsWithout } from './mapping-statements.mjs';
import { nextRowVersion, stampSeededVersions } from './dataverse-changes.mjs';
import { guidKey } from './dataverse-values.mjs';
import { referenceTable } from './record-values.mjs';
import { cloneStateData } from './state-clone.mjs';
import {
  appendStoredRecord,
  batchRecordEdits,
  pagedRecordsOf,
  readRecordValues,
  rowVersionFloor,
} from './record-tables.mjs';
import { compactRecordGraph } from './record-compaction.mjs';
import { stateSeedTime } from './record-date-seeds.mjs';
import { systemClock } from './runtime-clock.mjs';

const clone = cloneStateData;
const own = (value, key) => (value != null && Object.hasOwn(value, key) ? value[key] : undefined);
const idColumnOf = (state, table) => own(state.mappings, table)?.idColumn ?? `${table}id`;
const rowKey = (value) => guidKey(value) ?? String(value).toLowerCase();
// `missing` stands in for an absent key value (the scaffold counts such existing rows as '').
function* rowKeys(rows, column, missing) {
  for (const row of readRecordValues(rows)) yield rowKey(own(row, column) ?? missing);
}
const object = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const validName = (value) =>
  typeof value === 'string' && /^[\w.-]+$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);

function validateDatasetMappings(mappings, label) {
  for (const [table, mapping] of Object.entries(mappings ?? {})) {
    if (!validName(table) || !object(mapping))
      throw new Error(`${label}.mappings must contain valid table names and mapping objects`);
    for (const field of ['idColumn', 'entitySet'])
      if (mapping[field] !== undefined && !validName(mapping[field]))
        throw new Error(`${label}.mappings.${table}.${field} must be a valid name`);
  }
}

function validateDatasetTables(tables, label, validatedTables) {
  for (const [table, rows] of Object.entries(tables ?? {})) {
    if (!validName(table) || !Array.isArray(rows))
      throw new Error(`${label}.tables must contain valid table names and row arrays`);
    // A paged table advances its revision on every edit. Within one startup batch, don't decode
    // the same records for each slice. Ordinary arrays can change in place without a revision.
    const paged = pagedRecordsOf(rows);
    if (paged && validatedTables?.get(paged) === paged.revision) continue;
    for (const row of paged ? readRecordValues(rows) : rows)
      if (!object(row)) throw new Error(`${label}.tables.${table} rows must be objects`);
    if (paged) validatedTables?.set(paged, paged.revision);
  }
}

function validateDatasetPermissions(permissions, label) {
  if (permissions === undefined) return;
  if (!Array.isArray(permissions)) throw new Error(`${label}.permissions must be an array of permission objects`);
  for (const permission of permissions)
    if (!object(permission)) throw new Error(`${label}.permissions must be an array of permission objects`);
  // The permissions of a state are the ones it already runs with.
  if (label !== 'State') assertPermissionList(permissions, label);
}

function validateDatasetBody(value, label, validatedTables) {
  if (!object(value)) throw new Error(`${label} must be a dataset object`);
  for (const section of ['mappings', 'tables'])
    if (value[section] !== undefined && !object(value[section]))
      throw new Error(`${label}.${section} must be an object`);
  validateDatasetMappings(value.mappings, label);
  validateDatasetTables(value.tables, label, validatedTables);
  validateDatasetPermissions(value.permissions, label);
}

function validateDatasetPlugins(plugins = []) {
  if (!Array.isArray(plugins)) throw new Error('Dataset.plugins must be an array of declarative rules.');
  for (const plugin of plugins) {
    if (!object(plugin) || typeof plugin.id !== 'string' || !plugin.id.trim())
      throw new Error('Dataset.plugins requires a non-empty string id on each rule.');
    if (typeof plugin.entity !== 'string' || !plugin.entity.trim())
      throw new Error('Dataset.plugins requires an entity.');
    if (plugin.enabled !== undefined && typeof plugin.enabled !== 'boolean')
      throw new Error('Dataset.plugins enabled must be a boolean.');
    // Validate even a shadowed declaration, before the first rule with that ID wins.
    validatePlugin(plugin);
  }
}

function mergeDatasetPlugins(result, plugins = []) {
  const added = [];
  if (!plugins.length) return added;
  result.plugins ??= [];
  const ids = new Set(result.plugins.map((rule) => rule.id));
  for (const rule of plugins) {
    if (ids.has(rule.id)) continue;
    result.plugins.push(clone(rule));
    added.push(rule.id);
    ids.add(rule.id);
  }
  return added;
}

// Membership of an id in a target table: the primary key index of a paged table, otherwise a set of its keys.
// The index stores keys without braces and in their stored case, so a miss is conclusive only while every
// stored key is canonical (`looseBraceKeys` false); other tables fall back to the set.
function primaryPosition(target, idColumn, key) {
  const paged = pagedRecordsOf(target);
  if (!paged?.keyTree || paged.keyColumn !== idColumn) return undefined;
  const position = paged.primaryPositions(idColumn, key)?.[0];
  return position ?? (paged.looseBraceKeys ? undefined : -1);
}

function existingKeys(target, idColumn, missing) {
  let keys;
  return {
    has(id) {
      const key = rowKey(id),
        position = primaryPosition(target, idColumn, key);
      if (position !== undefined) return position >= 0;
      keys ??= new Set(rowKeys(target, idColumn, missing));
      return keys.has(key);
    },
  };
}

// `append(index)` adds a supplied row to the table.
function rowAdder(target, idColumn, append) {
  const existing = existingKeys(target, idColumn);
  const added = new Set();
  return (id, row, index) => {
    const key = rowKey(id);
    if (added.has(key) || existing.has(id)) return 'alreadyPresent';
    append(index);
    added.add(key);
    return 'added';
  };
}

// Compare the first stored version with the final patch. Seeding handles appended rows and explicit versions.
// Keep just the immutable payload id for a paged row.
function rememberPatchedVersion(tracked, paged, position, current, row) {
  if (!tracked) return;
  const { originals } = tracked;
  // The final scan cannot see a version overwritten by this patch. Only an explicit field
  // can replace or clear an earlier imported version; omission keeps it.
  if (Object.hasOwn(row, 'versionnumber')) {
    tracked.floor = Math.max(tracked.floor, rowVersionFloor(current.versionnumber));
    if (originals.get(position) === null) originals.delete(position);
  }
  if (position >= tracked.length) return;
  if (row.versionnumber != null) originals.set(position, null);
  else if (!originals.has(position) && current.versionnumber != null)
    originals.set(position, paged ? paged.id(position) : current);
}

// Index positions only for opt-in patches. Never keep a mutable facade for every row of a paged table.
function rowPatcher(target, idColumn, append, patches) {
  let positions;
  const paged = patches && pagedRecordsOf(target);
  const tracked = patches && (patches.get(target) ?? { length: target.length, originals: new Map(), floor: 0 });
  if (tracked) patches.set(target, tracked);
  // Rows this merge wrote: the key index follows at its end.
  const written = new Map();
  return (id, row, index) => {
    const key = rowKey(id);
    let position = written.get(key) ?? primaryPosition(target, idColumn, key);
    if (position === undefined) {
      if (!positions) {
        positions = new Map();
        let index = 0;
        for (const stored of rowKeys(target, idColumn)) positions.set(stored, index++);
      }
      position = positions.get(key);
    }
    if (position === undefined || position < 0) {
      written.set(key, target.length);
      append(index);
      return 'added';
    }
    const current = paged ? paged.raw(position) : target[position];
    const supplied = clone(row);
    rememberPatchedVersion(tracked, paged, position, current, supplied);
    written.set(key, position);
    const patched = { ...current, ...supplied, [idColumn]: current[idColumn] };
    // A replacement nested value may have a different serialized key order even when deeply equal.
    if (!paged?.canKeepPayload(position) || Object.keys(supplied).some((key) => !Object.is(current[key], patched[key])))
      target[position] = patched;
    return 'patched';
  };
}

/** Existing rows win unless a fragment explicitly patches the supplied fields. */
function mergeRows(state, tables = {}, report, { patchRows = false, patches, dates } = {}) {
  const from = { id: null, part: patchRows ? 'patched' : 'added' };
  for (const [table, rows] of Object.entries(tables)) {
    const idColumn = idColumnOf(state, table);
    const target = targetRows(state, table, rows, idColumn);
    const append = (index) => appendStoredRecord(target, rows, index);
    const write = patchRows ? rowPatcher(target, idColumn, append, patches) : rowAdder(target, idColumn, append);
    const entry = own(report, table) ?? (report[table] = { added: 0, alreadyPresent: 0 });
    if (patchRows) entry.patched = 0;
    batchRecordEdits(target, () => {
      let index = 0;
      for (const row of readRecordValues(rows)) {
        const id = own(row, idColumn);
        if (id == null) throw missingKey(table, index, idColumn);
        const outcome = write(id, row, index);
        entry[outcome]++;
        if (outcome === 'added') dates?.added(from, table, rowKey(id));
        if (outcome === 'patched') dates?.written(from, table, rowKey(id), Object.keys(row));
        index++;
      }
    });
  }
}

// Each catalogue with its `groupMetadata`. That of a base preset never changes the texts of a group.
function suppliedCatalogs(fragment, basePreset, packId, groupMetadata = 'existing') {
  const catalogs = [];
  if (basePreset?.personaCatalog !== undefined) {
    const source = `Preset ${basePreset.id ?? basePreset.name ?? 'base'}`;
    catalogs.push([validatePersonaCatalog(basePreset.personaCatalog, source), 'existing']);
  }
  if (fragment.personaCatalog !== undefined)
    catalogs.push([validatePersonaCatalog(fragment.personaCatalog, `Dataset ${packId ?? 'pack'}`), groupMetadata]);
  return catalogs;
}

function mergeCatalogs(state, catalogs) {
  let catalog = state.personaCatalog;
  for (const [added, groupMetadata] of catalogs) catalog = mergePersonaCatalogs(catalog, added, { groupMetadata });
  if (catalog !== undefined) state.personaCatalog = validatePersonaCatalog(catalog, 'Merged state');
}

function validatePersonaRoleDescriptor(descriptor) {
  if (
    !descriptor ||
    typeof descriptor !== 'object' ||
    Array.isArray(descriptor) ||
    typeof (descriptor.contactId ?? descriptor.id) !== 'string' ||
    !(descriptor.contactId ?? descriptor.id).trim() ||
    !Array.isArray(descriptor.roles) ||
    descriptor.roles.some((name) => typeof name !== 'string' || !name.trim())
  )
    throw datasetError(
      DATASET_ERRORS.membership,
      'Dataset personaRoles must contain explicit contactId and role-name arrays.',
    );
}

/** The web role memberships of the personas of a dataset. */
function datasetMemberships(result, fragment, basePreset, portal) {
  if (!portal || !Array.isArray(portal.records))
    throw new Error('Persona memberships require the selected imported portal export.');
  const descriptors = fragment.personaRoles ?? [];
  if (!Array.isArray(descriptors))
    throw new Error('Dataset personaRoles must be an array of { contactId, roles } descriptors.');
  const normalizeId = (value) =>
    guidKey(value) ??
    String(value ?? '')
      .replace(/[{}]/g, '')
      .toLowerCase();
  const contactIdColumn = idColumnOf(result, 'contact');
  const contacts = new Map((result.tables.contact ?? []).map((row) => [normalizeId(row[contactIdColumn]), row]));
  const generatedContacts = new Set(
    [...(basePreset?.tables?.contact ?? []), ...(fragment.tables?.contact ?? [])].map((row) =>
      normalizeId(row[contactIdColumn]),
    ),
  );
  for (const descriptor of descriptors) {
    validatePersonaRoleDescriptor(descriptor);
    const contact = contacts.get(normalizeId(descriptor.contactId ?? descriptor.id));
    if (!contact || Number(contact.statecode?.value ?? contact.statecode ?? 0) !== 0)
      throw datasetError(
        DATASET_ERRORS.membership,
        `Persona membership contact ${descriptor.contactId ?? descriptor.id} is missing or inactive in the merged local data.`,
      );
    if (!generatedContacts.has(normalizeId(descriptor.contactId ?? descriptor.id)))
      throw datasetError(
        DATASET_ERRORS.membership,
        `Persona membership contact ${descriptor.contactId ?? descriptor.id} must be supplied by this dataset or its base preset.`,
      );
  }
  // Resolve every role before adding any assignments. Catalogue metadata and
  // a base preset never implicitly create memberships during additive merge.
  return membershipsForRoles(portal, descriptors);
}

function addMemberships(state, assignments, portal) {
  if (!assignments.length) return 0;
  const keys = () => new Set((state.simulator?.contactRoles ?? []).map(roleKey)).size;
  const before = keys();
  grantContactRoles(portal, state, assignments);
  return keys() - before;
}

// Without an ID everything becomes ordinary data of the state.
function mergeAccess(state, { rules, permissions, catalogs, roles }, portal) {
  mergeCatalogs(state, catalogs);
  const plugins = mergeDatasetPlugins(state, rules).length;
  restoreConfiguredRules(state);
  return {
    plugins,
    permissions: mergePermissions(state, permissions),
    memberships: addMemberships(state, roles, portal),
  };
}

// The access parts of a slice, in the order of the datasets. Additive permissions are kept apart.
function stackSliceAccess(state, offers, { sliceId, portal, order, additive }) {
  const access = accessText(offers);
  const places = order ?? [...sliceOrder(state), sliceId];
  const records = stackAccess(state, { next: new Map([[sliceId, { added: { access } }]]), order: places, portal });
  const { pluginIds, claims } = records[sliceId];
  const grants = additive ? grantDatasetPermissions(state, additive, { sliceId, portal, order: places }) : 0;
  return {
    pluginIds,
    added: { ...claims, ...(access ? { access } : {}) },
    counts: {
      plugins: pluginIds.length,
      permissions: (claims.permissions?.length ?? 0) + grants,
      memberships: claims.contactRoles?.length ?? 0,
    },
  };
}

/** Every lookup with an ID and a table name in the listed tables resolves to a row. */
export function findDanglingLookups(
  state = requiredArgument('findDanglingLookups(state)', 'a runtime state'),
  tables = Object.keys(state.tables ?? {}),
) {
  return danglingLookups(
    state,
    tables.map((table) => [table, own(state.tables, table) ?? []]),
  );
}

function lookupTargets(state) {
  const indexes = new Map();
  return (table, id) => {
    if (!indexes.has(table)) indexes.set(table, existingKeys(own(state.tables, table) ?? [], idColumnOf(state, table)));
    return indexes.get(table).has(id);
  };
}

// `tables` are the rows to look at, as [table, rows]; the targets are those of the state.
function danglingLookups(state, tables, available) {
  const has = lookupTargets(state);
  const dangling = [];
  const checkRow = (table, row) => {
    for (const [field, value] of Object.entries(row)) {
      if (value?.id == null || Array.isArray(value)) continue;
      const target = referenceTable(value);
      if (!target) continue;
      const name = String(target).toLowerCase();
      const id = own(row, idColumnOf(state, table));
      if (!(available?.(table, rowKey(id), field, name, rowKey(value.id), has) ?? has(name, value.id)))
        dangling.push({ table, id, field, target, value: value.id });
    }
  };
  for (const [table, rows] of tables) for (const row of readRecordValues(rows)) checkRow(table, row);
  return dangling;
}

function validateMerge(
  state,
  fragment,
  {
    basePreset,
    portal,
    sliceId,
    validatedTables,
    materializePersonaMemberships = false,
    patchRows = fragment?.patchRows,
    groupMetadata = fragment?.groupMetadata,
  },
) {
  if (!state || typeof state !== 'object' || Array.isArray(state))
    throw new Error('state must be a Mirage state object');
  if (!object(state.mappings) || !Array.isArray(state.permissions))
    throw new Error(
      'state must contain mappings and an explicit permissions array (start the Mirage once to bootstrap it)',
    );
  validateDatasetBody(state, 'State', validatedTables);
  validateDatasetBody(fragment, 'Dataset', validatedTables);
  validateDatasetPlugins(fragment.plugins);
  if (basePreset !== undefined && basePreset !== null) validateDatasetBody(basePreset, 'Base preset', validatedTables);
  if (portal?.records) {
    // An unknown ID can name a web role of another website that uses the state.
    const webRoles = portalWebRoles(portal);
    assertLocalRoles(fragment.permissions, webRoles, 'Dataset', false);
    assertLocalRoles(basePreset?.permissions, webRoles, 'Base preset', false);
  }
  if (typeof materializePersonaMemberships !== 'boolean')
    throw new Error('materializePersonaMemberships must be a boolean');
  if (sliceId !== undefined && (typeof sliceId !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/i.test(sliceId)))
    throw new Error('sliceId must be a dataset identifier.');
  if (patchRows !== undefined && typeof patchRows !== 'boolean') throw new Error('patchRows must be a boolean.');
  if (groupMetadata !== undefined && !['existing', 'slice'].includes(groupMetadata))
    throw new Error('groupMetadata must be existing or slice.');
}

function recordDataset(result, fragment, { packId = 'pack', sliceId, receipt, order }, pluginIds) {
  const provenance = clone(fragment.provenance ?? {});
  const source = (result.provenance ??= {});
  if (sliceId === undefined) {
    source.dataPacks = { ...source.dataPacks, [packId]: provenance };
    return;
  }
  source.datasetSlices = order ?? [...(source.datasetSlices ?? []), sliceId];
  source.datasetSliceDetails = {
    ...source.datasetSliceDetails,
    [sliceId]: { packId, provenance, ...(pluginIds.length ? { pluginIds } : {}), ...receipt },
  };
}

// The position of a row in the fragment's own table, so an author finds it; absent for a row the state already had.
function fragmentRowIndex(result, fragment, { table, id }) {
  const key = rowKey(id);
  let index = 0;
  for (const stored of rowKeys(own(fragment.tables, table) ?? [], idColumnOf(result, table))) {
    if (stored === key) return index;
    index++;
  }
  return undefined;
}

// `later` (laterThan) has what the next datasets supply. A new state does not have that yet when it takes this fragment.
function assertDatasetLookups(result, fragment, later, stacked, sliceId) {
  const tables = Object.keys(fragment.tables ?? {}).map((table) => [table, own(result.tables, table) ?? []]);
  // A local deletion leaves the dataset's claim on the target. Exclude the old receipt of the slice being replaced.
  const supplied = stacked && suppliedRows(result, [sliceId]);
  // Only test the order for links supplied by this dataset. Earlier rows can have local edits, and a row that
  // comes to light is checked after the last dataset of the start.
  const available = (table, key, field, target, targetKey, has) =>
    (has(target, targetKey) || supplied(target, targetKey)) &&
    !(later?.(target, targetKey)?.isRow && stacked.supplies(sliceId, table, key, field));
  const dangling = danglingLookups(result, tables, stacked ? available : undefined).filter(
    ({ table, id, field }) => !later?.(table, rowKey(id))?.columns.has(field),
  );
  refuseLookups(dangling, (entry) => fragmentRowIndex(result, fragment, entry));
}

// The alternate keys of the `selected` tables. When only rows of `later` datasets repeat one, another new dataset can still
// replace such a row: answers the tables, for the check after the last dataset (uncoveredRows).
function assertStepAlternateKeys({ mappings, tables, settings }, selected, seeds, later) {
  const check = (rows) => assertDatasetAlternateKeys(mappings, rows, selected, settings?.collation, seeds);
  try {
    check(tables);
    return [];
  } catch (error) {
    if (!later) throw error;
    check(Object.fromEntries([...selected].map((table) => [table, rowsBefore(later, { mappings, tables }, table)])));
    return [...selected];
  }
}

// The rows of a table without what the `later` datasets supply.
function rowsBefore(later, state, table) {
  const idColumn = idColumnOf(state, table);
  return Array.from(readRecordValues(own(state.tables, table) ?? [])).flatMap((row) => {
    const supplied = later(table, rowKey(own(row, idColumn)));
    if (!supplied) return [row];
    if (supplied.isRow) return [];
    return [Object.fromEntries(Object.entries(row).filter(([name]) => !supplied.columns.has(name)))];
  });
}

function refuseLookups(dangling, rowIndexOf, note = '') {
  if (!dangling.length) return;
  const lookups = dangling
    .slice(0, 5)
    .map((entry) => ({ ...entry, row: rowIndexOf(entry) }))
    .map((entry) => ({
      ...entry,
      text:
        `${entry.table}(${entry.id}).${entry.field} -> ${entry.target}(${entry.value})` +
        (entry.row === undefined ? '' : ` [row ${entry.row}]`),
    }));
  const more = dangling.length > lookups.length ? `, and ${dangling.length - lookups.length} more` : '';
  throw datasetError(
    DATASET_ERRORS.lookup,
    `Generated data has ${dangling.length} unresolved lookup(s): ${lookups.map(({ text }) => text).join(', ')}${more}${note}`,
    { lookups: lookups.map(({ text: _text, ...entry }) => entry) },
  );
}

// Check the state and status reason together when a patch supplies only one.
function checkedRows(result, table, rows, checkRetainedStatus) {
  const isOpen = (row) => ('statuscode' in row ? !('statecode' in row) : checkRetainedStatus && 'statecode' in row);
  const idColumn = idColumnOf(result, table);
  const keyOf = (row) => rowKey(row[idColumn]);
  const open = new Map();
  for (const row of readRecordValues(rows)) if (isOpen(row)) open.set(keyOf(row), null);
  if (!open.size) return rows;
  for (const row of readRecordValues(result.tables[table])) {
    const key = keyOf(row);
    if (open.has(key)) open.set(key, { statecode: row.statecode, statuscode: row.statuscode });
  }
  return Array.from(readRecordValues(rows), (row) => {
    if (!isOpen(row)) return row;
    const stored = open.get(keyOf(row));
    if ('statuscode' in row) return stored?.statecode == null ? row : { ...row, statecode: stored.statecode };
    // A later patch may already have replaced this state and its reason.
    if (stored?.statuscode == null || !isDeepStrictEqual(row.statecode, stored.statecode)) return row;
    return { ...row, statuscode: stored.statuscode };
  });
}

// The rows must fit the columns of the state, by the checks that a project has for its fixtures (schemaViolations). The
// alternate keys are compared apart, over all rows and by the collation of the state (assertDatasetAlternateKeys).
function assertDatasetSchema(
  result,
  fragment,
  { rowIndexOf = (entry) => fragmentRowIndex(result, fragment, entry), note = '', patchRows = false } = {},
) {
  const names = Object.keys(fragment.tables ?? {});
  const index = fieldIndexFromMappings(
    Object.fromEntries(
      names.flatMap((table) => {
        const mapping = own(result.mappings, table);
        return mapping ? [[table, { ...mapping, alternateKeys: [] }]] : [];
      }),
    ),
  );
  const tables = Object.fromEntries(
    names.map((table) => {
      const checkRetainedStatus = patchRows && Boolean(index.tables[table]?.columns?.statuscode?.states);
      return [table, checkedRows(result, table, fragment.tables[table], checkRetainedStatus)];
    }),
  );
  const violations = schemaViolations(tables, index, {
    idColumn: (table) => idColumnOf(result, table),
  }).map((entry) => ({ ...entry, row: rowIndexOf({ ...entry, id: entry.sample }) }));
  if (!violations.length) return;
  const lines = formatViolations(violations).map((line, index) => {
    const { row } = violations[index];
    return row === undefined ? line : `${line} [first row ${row}]`;
  });
  throw datasetError(
    DATASET_ERRORS.schema,
    `Generated data does not match the bootstrapped schema:\n${lines.join('\n')}${note}`,
    { violations },
  );
}

const UNCOVERED = '. Another dataset had these rows before, so they were not in use until this change of the datasets.';

/**
 * Collects what the datasets that stay supply only now, because another one went, moved or changed. Nothing compared these
 * values with the other rows before, so `check(state)` refuses what a new state of the same datasets refuses. A caller with
 * several changes checks once after the last: one can supply what another needs. Create it before the first change.
 */
export function uncoveredRows(state) {
  const { datasetSlices = [], datasetSliceDetails: details } = state.provenance ?? {};
  const names = new Set(datasetSlices.flatMap((id) => Object.keys(details[id].added.supplied)));
  const seeds = snapshotSolutionKeys(state, names);
  const found = new Map();
  const transferred = new Map();
  const remapped = new Set();
  let mappings;
  let refreshed;
  let context;
  return {
    // A temporary mapping can go just before its replacement arrives. Check the surviving rows
    // against the mappings as each dataset sees them after all the changes of the start.
    remapped(affected, seen, records, ids = []) {
      for (const table of affected) remapped.add(table);
      mappings = seen;
      refreshed = new Set(ids);
      context = records;
    },
    add(stacked) {
      for (const { table, key } of stacked?.transferred ?? []) {
        if (!transferred.has(table)) transferred.set(table, new Set());
        transferred.get(table).add(key);
      }
      for (const { table, key, columns } of stacked?.uncovered ?? []) {
        if (!found.has(table)) found.set(table, new Map());
        const rows = found.get(table);
        rows.set(key, new Set([...(rows.get(key) ?? []), ...columns]));
      }
      for (const table of stacked?.unchecked ?? []) if (!found.has(table)) found.set(table, new Map());
    },
    check(changed) {
      if (mappings) {
        for (const [id, seen] of mappings) if (!refreshed.has(id)) assertRowsFit(changed, id, remapped, seen);
        for (const table of remapped) if (!found.has(table)) found.set(table, new Map());
        // Unchanged earlier layers already passed the check. A local edit made with a patch in
        // force need not have been valid before that patch.
        const check = (id, table, patch) => {
          if (!activeAlternateKeys(mappings.get(id)?.[table] ?? {}).length) return false;
          const before = beforePatchSteps({ datasetSlices, datasetSliceDetails: details }, patch, table);
          const after = beforePatchSteps(changed.provenance, patch, table);
          return !isDeepStrictEqual(before, after) || after.some((step) => step.rows && refreshed.has(step.id));
        };
        for (const { id, table, rows } of beforePatches(changed, stackContext(changed, context), check))
          assertDatasetAlternateKeys(mappings.get(id), { [table]: rows }, [table], changed.settings?.collation, seeds);
      }
      if (found.size) withDatasetCode(() => assertUncovered(changed, found, seeds));
      assertLookupOrder(changed, { datasetSlices, datasetSliceDetails: details }, transferred);
    },
  };
}

// Even an unchanged lookup can lose a target: its dataset overtook another one, or the target passed to another
// dataset. Check the final order, leaving unrelated edits and deleted rows alone.
function assertLookupOrder(state, before, transferred) {
  const { datasetSlices = [], datasetSliceDetails: details } = state.provenance ?? {};
  const previous = new Map(before.datasetSlices.map((id, i) => [id, i]));
  const moved = [];
  let earliest = previous.size;
  for (const id of datasetSlices.toReversed()) {
    const position = previous.get(id);
    if (position === undefined) continue;
    if (transferred.size || position > earliest) moved.push(id);
    else earliest = position;
  }
  const note = '. The target must come before or in the dataset that uses it.';
  if (previous.size && before.datasetSliceDetails !== details)
    refuseLookups(unresolvedPatchedLookups(state, { rowKey, has: lookupTargets(state) }), () => undefined, note);
  if (!moved.length) return;
  const names = new Set(moved.flatMap((id) => Object.keys(details[id].added.supplied)));
  const tables = [...names].map((table) => [table, own(state.tables, table) ?? []]);
  const dangling = danglingLookups(state, tables, lookupAvailability(state, { before, transferred }));
  refuseLookups(dangling, () => undefined, note);
}

function assertUncovered(state, found, seeds) {
  const tables = {};
  for (const [table, rows] of found) {
    if (!rows.size) continue;
    const idColumn = idColumnOf(state, table);
    tables[table] = [];
    for (const row of readRecordValues(own(state.tables, table) ?? [])) {
      const columns = rows.get(rowKey(own(row, idColumn)));
      if (columns)
        tables[table].push(
          Object.fromEntries(Object.entries(row).filter(([name]) => name === idColumn || columns.has(name))),
        );
    }
  }
  assertDatasetAlternateKeys(state.mappings, state.tables, found.keys(), state.settings?.collation, seeds);
  const dangling = danglingLookups(state, Object.entries(tables), lookupAvailability(state));
  const rowIndexOf = () => undefined;
  refuseLookups(dangling, rowIndexOf, UNCOVERED);
  assertDatasetSchema(state, { tables }, { rowIndexOf, note: UNCOVERED, patchRows: true });
}

/**
 * Merge a pack dataset fragment (and its base preset, when named) into a copy
 * of `state`. Returns { state, report }.
 */
const mergeDatasetState = (state, fragment, ...rest) =>
  withDatasetCode(() => withCopyableFragment(fragment, () => mergeFragment(state, fragment, ...rest)));

// What a fragment and its base preset supply besides rows. Additive permissions are kept apart.
function suppliedAccess(fragment, { basePreset, packId, additivePermissions, groupMetadata }) {
  if (additivePermissions !== undefined && typeof additivePermissions !== 'boolean')
    throw new Error('additivePermissions must be a boolean.');
  const permissions = [...(fragment.permissions ?? [])];
  return {
    base: {
      rules: [],
      permissions: basePreset?.permissions ?? [],
      catalogs: suppliedCatalogs({}, basePreset, packId),
      roles: [],
    },
    own: {
      rules: fragment.plugins ?? [],
      permissions: additivePermissions ? [] : permissions,
      catalogs: suppliedCatalogs(fragment, null, packId, groupMetadata),
      roles: [],
    },
    additive: additivePermissions ? permissions : undefined,
  };
}

// Adds to the counts of `report`, and answers the parts of the receipt of a slice.
function mergeSuppliedAccess(state, { base, own, additive }, options, report) {
  const { portal, sliceId, givenBase } = options;
  const count = ({ plugins, permissions, memberships }) => {
    report.addedPlugins += plugins;
    report.addedPermissions += permissions;
    report.addedMemberships += memberships;
  };
  if (givenBase) count(mergeAccess(state, base, portal));
  else for (const section of ['permissions', 'catalogs']) own[section].unshift(...base[section]);
  if (sliceId !== undefined) {
    const slice = stackSliceAccess(state, own, { ...options, additive });
    count(slice.counts);
    return slice;
  }
  if (additive) throw new Error('additivePermissions requires a sliceId.');
  count(mergeAccess(state, own, portal));
  return {};
}

const ownerOf = (sliceId) => (sliceId === undefined ? 'the supplied dataset' : `the dataset '${sliceId}'`);
const earlierRecord = (state, { refreshes, sliceId }) =>
  refreshes ? state.provenance.datasetSliceDetails[sliceId].added : undefined;

// A refresh has worked the mappings out before: only copies of what the sources state can still be missing.
const mappingsToMerge = (state, mappings = {}, { refreshes }) =>
  refreshes ? Object.fromEntries(Object.entries(mappings).filter(([table]) => !own(state.mappings, table))) : mappings;

// The mappings as a slice finds and completes them: later ones can have changed them since.
const mappingsSeen = (state, { refreshes, sliceId }) => (refreshes ? refreshes.seenBy(sliceId) : state.mappings);

// The mappings that a slice supplied, for its receipt. A refresh has worked `mapped` out before.
function receiptMappings(merged, state, options) {
  const earlier = earlierRecord(state, options);
  return { ...mappingRecord(merged, earlier), ...(earlier?.mapped ? { mapped: earlier.mapped } : {}) };
}

function mergeFragment(state, fragment, options = {}, copy = clone, captureSeeds) {
  validateMerge(state, fragment, options);
  const {
    basePreset,
    packId,
    sliceId,
    materializePersonaMemberships,
    portal,
    additivePermissions,
    patchRows = fragment.patchRows,
    groupMetadata = fragment.groupMetadata,
  } = options;
  const result = copy(state);
  // Only a slice has a receipt: drift checks and refreshes read it.
  // `givenBase` says that the caller brought the base preset: what it adds is ordinary data, as no refresh brings it again.
  const { receipt: receiptParts, givenBase = false } = options;
  const report = {
    base: {},
    generated: {},
    addedPlugins: 0,
    addedPermissions: 0,
    addedMemberships: 0,
    schemaViolations: 0,
  };
  if (
    sliceId &&
    !options.refreshes &&
    datasetApplied(result, { id: sliceId, pack: packId, additivePermissions }, portal)
  )
    return { state: result, report };
  result.tables ??= {};
  const selected = new Set([
    ...Object.keys(basePreset?.tables ?? {}),
    ...Object.keys(fragment.tables ?? {}),
    ...Object.keys(basePreset?.mappings ?? {}),
    ...Object.keys(fragment.mappings ?? {}),
  ]);
  const merged = [];
  const wanted = (mappings) => mappingsToMerge(result, mappings, options);
  const isSlice = sliceId !== undefined;
  const owner = ownerOf(sliceId);
  if (basePreset) {
    const base = mergeMappings(result, wanted(basePreset.mappings), () => `the base preset of ${owner}`, {
      isSlice: isSlice && !givenBase,
    });
    if (!givenBase) merged.push(base);
    storeAssignedMemberships(result, basePreset.tables);
  }
  // A fragment's named base seeds the same way as the profile's startup preset.
  const seeds = captureSeeds?.(result, selected, basePreset?.tables);
  merged.push(mergeMappings(result, wanted(fragment.mappings), () => owner, { isSlice }));
  storeAssignedMemberships(result, fragment.tables);
  const baseParts = basePreset ? [{ part: 'added', body: basePreset, report: report.base }] : [];
  if (givenBase) mergeParts(result, baseParts, options);
  const parts = [
    ...(givenBase ? [] : baseParts),
    { part: patchRows ? 'patched' : 'added', body: fragment, report: report.generated },
  ];
  const stacked = sliceId === undefined ? undefined : stackSlice(result, { ...options, patchRows }, parts);
  if (!stacked) mergeParts(result, parts, options);
  const later = stacked?.laterThan(sliceId);
  const unchecked = assertStepAlternateKeys(result, selected, seeds, later);
  const supplied = suppliedAccess(fragment, { ...options, groupMetadata });
  assertDatasetLookups(result, fragment, later, stacked, sliceId);
  assertDatasetSchema({ ...result, mappings: mappingsSeen(result, options) }, fragment, { patchRows });
  if (materializePersonaMemberships) supplied.own.roles = datasetMemberships(result, fragment, basePreset, portal);
  const { pluginIds = [], added } = mergeSuppliedAccess(result, supplied, options, report);
  const receipt = stacked && {
    ...receiptParts,
    added: {
      ...stacked.records[sliceId],
      ...receiptMappings(merged, state, options),
      ...added,
    },
  };
  recordDataset(result, fragment, { ...options, receipt }, pluginIds);
  return { state: result, report, stacked: stacked && { ...stacked, unchecked } };
}

// Without an ID the rows become ordinary data of the state.
function mergeParts(state, parts, { patches, receipt }) {
  const dates = receipt && dateRecorder();
  for (const { part, body, report } of parts) {
    mergeRows(state, body.tables, report, { patchRows: part === 'patched', patches, dates });
    dates?.register(state, { id: null, part }, body);
  }
}

const sliceOrder = (state) => state.provenance?.datasetSlices ?? [];
const stackContext = (state, records) => ({
  needed: (rows) => referencedRows(state, rows, { idColumnOf, rowKey }),
  prepare: (body, pack) => withDates(body, records, { pack, mappings: state.mappings }),
  dated: records?.time?.dated,
  idColumnOf,
  rowKey,
});

// The rows of a slice: `order` has its place among the others, else it is the last one.
function stackSlice(state, { sliceId: id, packId, patchRows, receipt, records, order, refreshes }, parts) {
  const isFile = packId === FILE_PACK;
  const patches = patchRows === true;
  const layer = { id, isFile, patches, temporary: receipt.options.temporary === true, parts };
  // A row that went for another key takes them along.
  if (isFile && patches) layer.projectColumns = refreshes?.projectColumns;
  return stackDatasets(state, {
    next: new Map([[id, layer]]),
    order: order ?? [...sliceOrder(state), id],
    // What a project added to a row of a dataset file stays.
    keepsEdits: () => isFile && patches,
    ...stackContext(state, records),
  });
}

// The caller owns a private startup snapshot (paged tables fork their immutable pages).
// All slices publish with that snapshot, so a failed later generator leaves no earlier receipt. With `uncovered`
// (uncoveredRows), here and in the functions below, the caller checks the rows that come to light.
export async function applyStartupDatasets(state, datasets, sources, refreshing = []) {
  const uncovered = sources.uncovered ?? uncoveredRows(state);
  const batch = { versionsInitialized: false, validatedTables: new WeakMap() };
  const added = datasets.filter((item) => !datasetApplied(state, item, sources.portal));
  // Insertions and refreshes can depend on one another. Apply both in the profile's order, so each sees its earlier
  // targets and mappings. Datasets appended at the end still load one at a time.
  const kept = sliceOrder(state);
  const last = datasets.findLastIndex(({ id }) => kept.includes(id));
  const throughLast = datasets.slice(0, last + 1).map(({ id }) => id);
  const insertions = added.filter(({ id }) => throughLast.includes(id));
  const changes = [...refreshing, ...insertions];
  let keptRows;
  if (changes.length || !isInOrder(state, datasets)) {
    const order = profileOrder(kept, throughLast);
    const { final } = await changeDatasets(state, changes, sources, { order, datasets, uncovered, batch });
    keptRows = final?.kept;
  }
  const appended = added.slice(insertions.length);
  for (const item of appended) {
    const loaded = await loadDataset(state, item, sources, batch.validatedTables);
    const order = orderFor(state, datasets, item.id);
    uncovered.add(applyDataset(state, item, { ...loaded, order }, sources.portal, batch).stacked);
  }
  // An appended dataset can take over a row that was kept only because another row needed it.
  if (appended.length && keptRows?.length) recheckKeptRows(state, keptRows, sources, uncovered);
  if (!sources.uncovered) uncovered.check(state);
  recordLostColumns(state, { idColumnOf, rowKey });
}

// The order of the profile decides which dataset wins, also on a state that applied them in another one.
function orderDatasets(state, datasets, { records, portal }, uncovered) {
  if (isInOrder(state, datasets)) return;
  const order = orderFor(state, datasets);
  const stacked = stackDatasets(state, { order, ...stackContext(state, records) });
  uncovered.add(stacked);
  stampStacked(state, stacked, records);
  stackAccess(state, { order, portal });
  state.provenance.datasetSlices = order;
}

// The dates of a fragment as its rows are stored: `$time` values, and `asOf` (record-date-seeds.mjs).
const withDates = (fragment, context, options) =>
  withDatasetCode(() => context?.time?.prepare(fragment, options) ?? fragment);

async function loadDataset(state, item, sources, validatedTables) {
  const { packs, records, portal, metadata } = sources;
  const loaded = await startupDataset(packs, item, { portal, metadata, records: records?.records });
  return preparedDataset(state, item, loaded, sources, validatedTables);
}

// A supplied fragment as the merge takes it: checked, with its dates and with the base preset it names.
function preparedDataset(
  state,
  item,
  { packId, fragment: supplied, version },
  { library, records, refuseContradictingRoles },
  validatedTables,
) {
  const finished = finishRecordSources(supplied);
  withDatasetCode(() => validateDatasetBody(finished, 'Dataset ' + item.id, validatedTables));
  const fragment = withDates(finished, records, { pack: packId, mappings: state.mappings });
  const basePreset = fragment.base ? resolvePreset(state, fragment.base, library, records) : null;
  if (fragment.base && !basePreset)
    throw datasetError(
      DATASET_ERRORS.invalid,
      `Dataset '${item.id}' of data pack '${packId}' names the base preset '${fragment.base}', which is unavailable. Available: ${nameList(Object.keys(library ?? {}))}.`,
    );
  for (const { permissions } of [fragment, basePreset ?? {}])
    refuseContradictingRoles?.(permissions, 'Dataset ' + item.id);
  return { packId, fragment, version, basePreset, records };
}

// Allocate after seeding so patches and additions share a counter above all imported versions.
function stampPatchedVersions(state, patches) {
  const store = { state };
  for (const [rows, { originals }] of patches) {
    if (!originals.size) continue;
    const paged = pagedRecordsOf(rows);
    batchRecordEdits(rows, () => {
      for (const [index, original] of originals) {
        if (original === null || (paged && paged.id(index) === original)) continue;
        const before = paged ? paged.session.readRow(original) : original;
        const row = paged ? paged.raw(index) : rows[index];
        if (!isDeepStrictEqual(before, row)) rows[index] = { ...row, versionnumber: nextRowVersion(store) };
      }
    });
  }
}

// Two logical names may share one physical array. Stamp its complete appended range once.
function stampDatasetAdditions(state, report, batch) {
  const tables = [];
  const added = new Map();
  for (const part of [report.base, report.generated]) {
    for (const [name, counts] of Object.entries(part)) {
      const rows = state.tables[name];
      if (!added.has(rows)) tables.push(name);
      added.set(rows, (added.get(rows) ?? 0) + counts.added);
    }
  }
  // After the first scan only this slice's tables can introduce higher versions on the private snapshot.
  stampSeededVersions(state, tables, {
    added: (_name, rows) => added.get(rows),
    scanSuppliedOnly: batch?.versionsInitialized,
  });
  if (batch && tables.length) batch.versionsInitialized = true;
}

// The rows that a slice added or changed get a new version, and the others keep theirs.
function stampStacked(state, { appended, edited, floor }, records, batch) {
  if (!records) return;
  // No version comes back, also not one that is overwritten now.
  let highest = Math.max(state.rowVersion ?? 0, floor);
  for (const { before } of edited) highest = Math.max(highest, rowVersionFloor(before));
  if (highest) state.rowVersion = highest;
  const names = new Map(Object.entries(state.tables).map(([name, rows]) => [rows, name]));
  const tables = new Set([...appended.keys(), ...edited.map(({ rows }) => rows)]);
  stampSeededVersions(
    state,
    [...tables].map((rows) => names.get(rows)),
    {
      added: (_name, rows) => appended.get(rows),
      scanSuppliedOnly: batch?.versionsInitialized,
    },
  );
  if (batch && tables.size) batch.versionsInitialized = true;
  if (!edited.length) return;
  const note = versionNotes(state);
  for (const [rows, entries] of Map.groupBy(edited, ({ rows }) => rows))
    batchRecordEdits(rows, () => {
      for (const { index, table, key, before, isVersioned } of entries) {
        const row = pagedRecordsOf(rows)?.raw(index) ?? rows[index];
        // A row without a version has its content as its ETag.
        const isStamped = !isVersioned && Object.hasOwn(row, 'versionnumber');
        const next = isStamped ? nextRowVersion({ state }) : row.versionnumber;
        if (isStamped) rows[index] = { ...row, versionnumber: next };
        note({ table, key, version: before, next });
      }
    });
}

// For a refresh, `order` has the place of the slice, and `refreshes` the mappings that are in force (startRemapping).
function applyDataset(state, item, loaded, portal, batch) {
  const { packId, fragment, version, basePreset, records, order, refreshes, given } = loaded;
  const { id, groupMetadata, additivePermissions } = item;
  const patches = records ? new Map() : undefined;
  const patched = patchesRows(item, fragment);
  if (item.temporary && (patched || (groupMetadata ?? fragment.groupMetadata) === 'slice'))
    throw datasetError(
      DATASET_ERRORS.invalid,
      `Dataset '${id}' is temporary, so it only adds rows: its data takes no patchRows: true or groupMetadata: slice.`,
    );
  const { report, stacked } = mergeDatasetState(
    state,
    fragment,
    {
      packId,
      basePreset,
      portal,
      sliceId: id,
      patchRows: patched,
      patches,
      records,
      order,
      refreshes,
      validatedTables: batch?.validatedTables,
      groupMetadata,
      additivePermissions,
      materializePersonaMemberships: fragment.personaRoles !== undefined,
      receipt: sliceReceipt(version, item, given),
    },
    (value) => value,
    snapshotSolutionKeys,
  );
  if (stacked) stampStacked(state, stacked, records, batch);
  else if (records) {
    for (const { floor } of patches.values()) if (floor) state.rowVersion = Math.max(state.rowVersion ?? 0, floor);
    stampDatasetAdditions(state, report, batch);
    stampPatchedVersions(state, patches);
  }
  if (item.temporary) markTemporary(state, id);
  return { ...report, stacked };
}

const missingKey = (table, row, idColumn, owner = '') =>
  datasetError(
    DATASET_ERRORS.keyMissing,
    `Cannot merge ${table} row without ${idColumn} (row ${row} of the supplied rows${owner}).`,
    { table, row, idColumn },
  );
const rowsAdded = (tables) => Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, { ...rows }]));

/**
 * Merges a dataset the caller holds into a snapshot of a running state that the caller saves, by the rules of a startup
 * slice. `id` names the slice: a state that already has it is left as it is. Without one the merge leaves no slice.
 */
export function mergeGivenDataset(state, fragment, item, sources) {
  const none = { applied: false, tables: {}, plugins: 0, permissions: 0, memberships: 0 };
  if (item.id !== undefined && datasetApplied(state, item, sources.portal)) return none;
  const given = { packId: item.pack ?? 'dataset', fragment, version: fragment?.provenance?.version };
  const loaded = preparedDataset(state, { ...item, id: item.id ?? given.packId }, given, sources);
  const isSlice = item.id !== undefined;
  const report = applyDataset(state, item, { ...loaded, given: true }, sources.portal);
  if (isSlice) recordLostColumns(state, { idColumnOf, rowKey });
  return {
    applied: true,
    tables: rowsAdded(report.generated),
    ...(loaded.basePreset ? { base: rowsAdded(report.base) } : {}),
    plugins: report.addedPlugins,
    permissions: report.addedPermissions,
    memberships: report.addedMemberships,
  };
}

/** Refuses a body that replaces the data of a running state for the reasons a dataset is refused. */
export function checkReplacingDataset(body) {
  withDatasetCode(() => {
    validateDatasetBody(body, 'Dataset');
    validateDatasetPlugins(body.plugins);
  });
}

/** Findings for the applied datasets that the loaded packs or the profile now define differently. */
export async function datasetDrift(state, datasets, { packs, portal, metadata }) {
  const findings = [];
  for (const item of datasets) {
    const receipt = state.provenance?.datasetSliceDetails?.[item.id];
    if (!receipt) continue;
    const options = sliceOptions(item);
    let storedOptions = receipt.options;
    let version;
    // A slice applied without a version has nothing to compare, so its generator does not run.
    if (receipt.version !== undefined)
      try {
        if (item.file) {
          // A file patches by default. Older receipts omitted both the default and an explicit false from options.
          const file = readDatasetFile(item);
          version = file.version;
          storedOptions = { ...storedOptions, patchRows: receipt.added.patches };
          options.patchRows = patchesRows(item, file.slice);
        } else version = await datasetVersion(packs, item, { portal, metadata });
      } catch (error) {
        findings.push({
          code: 'DATASET_VERSION_UNAVAILABLE',
          severity: 'warning',
          dataset: item.id,
          pack: receipt.packId ?? null,
          message: `The current version of dataset '${item.id}' could not be read: ${error.message} The state keeps the stored data.`,
        });
      }
    const drift = sliceDrift(item.id, { ...receipt, options: storedOptions }, { version, options });
    if (drift) findings.push(drift);
  }
  return findings;
}

/** The item a refresh of an applied slice uses: the one of the startup profile, else what the receipt recorded. */
export function appliedDataset(state, id, datasets = []) {
  const receipt = state.provenance?.datasetSliceDetails?.[id];
  const applied = state.provenance?.datasetSlices ?? [];
  if (!applied.includes(id))
    throw datasetError(
      DATASET_ERRORS.sliceUnknown,
      `Dataset '${id}' is not applied to this state. Applied datasets: ${nameList(applied)}.`,
    );
  const configured = datasets.find((item) => item.id === id);
  if (configured) return configured;
  return {
    id,
    profile: id,
    ...receipt?.options,
    ...(receipt?.packId ? { pack: receipt.packId } : {}),
    additivePermissions: Object.hasOwn(state.datasetPermissions ?? {}, id),
  };
}

/**
 * Replace one applied slice on a snapshot the caller owns and saves: take back what the slice added, then merge what
 * the loaded pack now answers. The slice keeps its place in the order. Local edits of its rows and rules are lost; in a
 * row of a dataset file only those of the columns that the file has or had. A row that other data still refers to stays,
 * and is named in the report.
 */
export async function refreshDataset(state, item, sources) {
  const [report] = await refreshDatasets(state, [item], sources);
  return report;
}

/** The same for several slices, which are replaced together: one can state the key that another one states now too. */
export async function refreshDatasets(state, items, sources) {
  if (!items.length) return [];
  const uncovered = sources.uncovered ?? uncoveredRows(state);
  const { refreshed, final, remapping } = await changeDatasets(state, items, sources, { uncovered });
  if (!sources.uncovered) uncovered.check(state);
  recordLostColumns(state, { idColumnOf, rowKey });
  const reports = new Map();
  for (const entry of refreshed) {
    const { item } = entry;
    reports.set(item, refreshReport({ ...entry, final, rekeyed: remapping.removed.get(item.id) }));
  }
  return items.map((item) => reports.get(item));
}

// A startup may move and insert datasets as it refreshes others. Plan their mappings together, then give each
// its place among the slices already in the state. Only the explicit refresh API needs the per-slice reports.
async function changeDatasets(state, items, sources, { order = sliceOrder(state), datasets = [], uncovered, batch }) {
  for (const item of items) datasetApplied(state, item, sources.portal);
  const refreshed = [];
  for (const item of items.toSorted((a, b) => order.indexOf(a.id) - order.indexOf(b.id))) {
    const loaded = await loadDataset(state, item, sources, batch?.validatedTables);
    withDatasetCode(() => validateDatasetPlugins(loaded.fragment.plugins));
    refreshed.push({ item, loaded, receipt: state.provenance.datasetSliceDetails[item.id] });
  }
  const remapping = startRemapping(state, refreshed, sources, uncovered, order);
  orderDatasets(state, datasets, sources, uncovered);
  const kept = [];
  for (const entry of refreshed) {
    const { item, loaded } = entry;
    const current = orderFor(state, datasets, item.id);
    const report = applyDataset(
      state,
      item,
      { ...loaded, order: current, refreshes: remapping },
      sources.portal,
      batch,
    );
    uncovered.add(report.stacked);
    // Keep only the counts, so the row indexes of this step can be released before the next one.
    const { removed, replaced } = report.stacked;
    entry.report = { generated: report.generated, removed, replaced };
    for (const row of report.stacked.kept) kept.push(row);
  }
  // A later slice or the removal of a role assignment can drop the last reference to a row that had to stay.
  // Reconsider the whole group together, so links among the dropped rows do not keep each other alive.
  const final = kept.length ? recheckKeptRows(state, kept, sources, uncovered) : undefined;
  remapping.finish();
  return { refreshed, final, remapping };
}

function recheckKeptRows(state, kept, { records }, uncovered) {
  const final = stackDatasets(state, { order: sliceOrder(state), recheck: kept, ...stackContext(state, records) });
  stampStacked(state, final, records);
  uncovered.add(final);
  return final;
}

function refreshReport({ item, loaded, receipt, report, final, rekeyed }) {
  const { id } = item;
  const keepRows = patchesRows(item, loaded.fragment) === true && ownsRows(item);
  const kept = final?.kept.filter((row) => row.dataset === id) ?? [];
  const replaced = report.replaced[id] ?? {};
  const removed = { ...report.removed[id], ...rekeyed };
  for (const [table, count] of Object.entries(final?.removed[id] ?? {})) removed[table] = (removed[table] ?? 0) + count;
  const tables = Object.keys(receipt.added.supplied);
  return {
    id,
    pack: loaded.packId,
    version: loaded.version ?? null,
    previousVersion: receipt.version ?? null,
    added: Object.fromEntries(
      Object.entries(report.generated).map(([table, counts]) => [table, counts.added + (replaced[table] ?? 0)]),
    ),
    removed: Object.fromEntries(tables.map((table) => [table, (removed[table] ?? 0) + (replaced[table] ?? 0)])),
    // A dataset file writes into the rows that stay, also into those of a preset.
    ...(keepRows
      ? {
          updated: Object.fromEntries(Object.entries(report.generated).map(([table, { patched }]) => [table, patched])),
        }
      : {}),
    ...(kept.length ? { keptRows: kept.map(({ table, id: row }) => ({ table, id: row })) } : {}),
  };
}

/**
 * Takes the temporary slices `ids` back on a snapshot the caller owns and saves, as a start does that does not name them.
 * Rows and rules that changed since stay, and so do rows that other data refers to. `sameDates` is that of changedSince().
 * Answers for each what went and what stayed.
 */
export function takeBackDatasets(state, ids, { portal, metadata, sameDates, records, uncovered: collected }) {
  return withDatasetCode(() => {
    const uncovered = collected ?? uncoveredRows(state);
    const reports = new Map(
      ids.map((id) => {
        const receipt = state.provenance.datasetSliceDetails[id];
        const report = { id, pack: receipt.packId ?? null, changedRows: [], changedRules: [] };
        return [id, { report, changed: changedSince(receipt, sameDates) }];
      }),
    );
    const order = sliceOrder(state).filter((id) => !reports.has(id));
    const next = new Map(ids.map((id) => [id, null]));
    stackAccess(state, {
      next,
      order,
      portal,
      stays(id, rule) {
        const { report, changed } = reports.get(id);
        const isChanged = changed.rule(rule);
        if (isChanged) report.changedRules.push(rule.id);
        return isChanged;
      },
    });
    const stacked = stackDatasets(state, {
      next,
      order,
      stays(id, { table, key, row, idColumn }) {
        const { report, changed } = reports.get(id);
        const isChanged = changed.row(table, key, row);
        if (isChanged) report.changedRows.push({ table, id: row[idColumn] });
        return isChanged;
      },
      ...stackContext(state, records),
    });
    uncovered.add(stacked);
    const keptKeys = takeBackMappings(state, ids, {
      portal,
      metadata,
      recheck: (affected, seen) => uncovered.remapped(affected, seen, records),
    });
    const { datasetSliceDetails: details } = state.provenance;
    state.provenance.datasetSliceDetails = Object.fromEntries(
      Object.entries(details).filter(([id]) => !reports.has(id)),
    );
    state.provenance.datasetSlices = order;
    stampStacked(state, stacked, records);
    recordLostColumns(state, { idColumnOf, rowKey });
    if (!collected) uncovered.check(state);
    return [...reports.values()].map(({ report }) => ({
      ...report,
      removed: stacked.removed[report.id] ?? {},
      referencedRows: stacked.kept
        .filter(({ dataset }) => dataset === report.id)
        .map(({ table, id }) => ({ table, id })),
      keptKeys: keptKeys
        .filter(({ dataset }) => dataset === report.id)
        .map(({ table, idColumn }) => ({ table, idColumn })),
    }));
  });
}

/**
 * A preset with data replaces the rows and drops the slices, but leaves the grants, roles and personas of a state that it
 * has none for. Those of the temporary slices `ids` go too. `permissions`: whether the preset left the permissions.
 */
export function retireTemporaryAccess(state, ids, { portal, permissions }) {
  const order = sliceOrder(state).filter((id) => !ids.includes(id));
  stackAccess(state, { next: new Map(ids.map((id) => [id, null])), order, portal, permissions, rules: false });
}

// Only slices that the state already has can have old rows to take back.
// For refreshed slices, before their rows are replaced: a table that they still have takes its new mapping now, and
// the rows that they stored by another key go. A table that they no longer have follows in `finish`, when its rows are gone.
// `removed` has for each slice how many rows went here, by table.
function startRemapping(state, refreshed, sources, uncovered, order) {
  const ids = refreshed.map(({ item }) => item.id);
  const replacing = ids.filter((id) => sliceOrder(state).includes(id));
  const bodies = refreshed.flatMap(({ loaded: { basePreset, fragment } }) => [basePreset ?? {}, fragment]);
  const again = withDatasetCode(() =>
    redefinedMappings(
      state,
      refreshed.map(({ item, loaded: { basePreset, fragment } }) => [
        item.id,
        [basePreset?.mappings, fragment.mappings],
      ]),
      sources,
      order,
    ),
  );
  const isNamed = (table) =>
    !replacing.length || bodies.some(({ mappings, tables }) => own(mappings, table) || own(tables, table));
  const named = [...again.affected].filter(isNamed);
  const nextKey = (table) => own(again.mappings, table)?.idColumn ?? `${table}id`;
  const rekeyed = new Set(named.filter((table) => nextKey(table) !== idColumnOf(state, table)));
  const removed = new Map();
  const added = new Map(
    [...rekeyed].map((table) => [
      table,
      projectColumns(state, ids, table, { keys: [idColumnOf(state, table), nextKey(table)], rowKey }),
    ]),
  );
  if (replacing.length && rekeyed.size) {
    const comes = cachedKeys((table) =>
      bodies.flatMap(({ tables }) => [...rowKeys(own(tables, table) ?? [], nextKey(table))]),
    );
    for (const id of replacing) removed.set(id, takeBackRows(state, id, { rekeyed, comes }, { ...sources, uncovered }));
  }
  const settle = (tables, isOfDataset) => withDatasetCode(() => settleMappings(state, tables, again, isOfDataset));
  const formerKeys = new Map([...again.affected].map((table) => [table, idColumnOf(state, table)]));
  const swapKeys = (tables) => {
    for (const table of tables) {
      const keys = [formerKeys.get(table), idColumnOf(state, table)];
      if (keys[0] !== keys[1]) rekeyClaims(state, table, keys);
    }
  };
  settle(named, suppliedRows(state));
  swapKeys(named);
  const seen = new Map(again.order.map((id) => [id, again.seenBy(id)]));
  for (const { item, loaded } of refreshed)
    for (const { tables = {} } of [loaded.basePreset ?? {}, loaded.fragment])
      for (const [table, rows] of Object.entries(tables))
        assertStepKeys(state, seen.get(item.id), table, rows, item.id);
  return {
    removed,
    seenBy: (id) => seen.get(id),
    projectColumns: (table) => added.get(table),
    finish() {
      const dropped = [...again.affected].filter((table) => !isNamed(table));
      // What is still there of a refreshed slice stays for other data, as the rows of a person do.
      settle(dropped, suppliedRows(state, ids));
      swapKeys(dropped);
      uncovered.remapped(again.affected, seen, sources.records, ids);
    },
  };
}

// The rows of a slice that stays must fit the columns as it finds them now, as in a new state.
function assertRowsFit(state, id, affected, mappings) {
  const tables = {};
  for (const table of affected) {
    const rows = valuesOfDataset(state, id, table, { idColumn: idColumnOf(state, table), rowKey });
    if (!rows.length) continue;
    assertStepKeys(state, mappings, table, rows, id);
    tables[table] = rows;
  }
  const note = `. These are rows of the dataset '${id}', which was not refreshed.`;
  const patchRows = state.provenance.datasetSliceDetails[id].added.patches;
  const options = { rowIndexOf: () => undefined, note, patchRows };
  withDatasetCode(() => assertDatasetSchema({ mappings, tables: state.tables }, { tables }, options));
}

// A new state stores the rows of a slice by the key that is known then (`mappings`). When a later slice states the key, they
// need their ID in that column too.
function assertStepKeys(state, mappings, table, rows, id) {
  const first = idColumnOf({ mappings }, table);
  let index = 0;
  for (const row of readRecordValues(rows)) {
    if (own(row, first) == null) throw missingKey(table, index, first, ` of the dataset '${id}'`);
    index++;
  }
  refuseRowsWithout({ tables: { [table]: rows } }, table, [first, idColumnOf(state, table)], () => 'a later dataset');
}

// The rows of a slice in the tables whose key changes: they are found by the former one. One that other data refers to goes
// too when the new rows have its ID.
function takeBackRows(state, id, { rekeyed, comes }, { records, uncovered }) {
  const { added, packId } = state.provenance.datasetSliceDetails[id];
  const isRekeyed = ([table]) => rekeyed.has(table);
  const partsOf = (texts, wanted) =>
    Object.fromEntries(Object.entries(texts ?? {}).filter((entry) => isRekeyed(entry) === wanted));
  const withRecords = (wanted) => ({
    ...added,
    supplied: partsOf(added.supplied, wanted),
    sources: partsOf(added.sources, wanted),
  });
  const withAdded = (value) => {
    const { datasetSliceDetails: details } = state.provenance;
    state.provenance.datasetSliceDetails = { ...details, [id]: { ...details[id], added: value } };
  };
  withAdded(withRecords(true));
  const context = stackContext(state, records);
  const stacked = stackDatasets(state, {
    ...context,
    next: new Map([[id, null]]),
    order: sliceOrder(state).filter((other) => other !== id),
    keepsEdits: () => packId === FILE_PACK && added.patches,
    needed: (rows) => [...context.needed(rows)].filter(({ table, key }) => !comes(table).has(key)),
  });
  withAdded(withRecords(false));
  uncovered.add(stacked);
  stampStacked(state, stacked, records);
  return stacked.removed[id] ?? {};
}

const cachedKeys = (read) => {
  const keys = new Map();
  return (table) => {
    if (!keys.has(table)) keys.set(table, new Set(read(table)));
    return keys.get(table);
  };
};

export function mergeDataset(state, fragment, options) {
  const call = 'mergeDataset(state, fragment, options)';
  withDatasetCode(() => {
    if (state === undefined) requiredArgument(call, 'a Mirage state object');
    if (fragment === undefined) requiredArgument(call, 'a dataset fragment');
    assertKnownOptions(call, options, [
      'basePreset',
      'packId',
      'sliceId',
      'materializePersonaMemberships',
      'portal',
      'additivePermissions',
      'patchRows',
      'groupMetadata',
    ]);
  });
  withDatasetCode(() => validateMerge(state, fragment, options ?? {}));
  const context = { time: stateSeedTime(state, systemClock.now()) };
  const dated = (body) => withDates(body, context, { mappings: state.mappings });
  const settings = options?.basePreset ? { ...options, basePreset: dated(options.basePreset) } : { ...options };
  settings.records = context;
  const { sliceId, packId, patchRows, groupMetadata, portal } = settings;
  const resultOf = ({ state: merged, report }) => ({ state: merged, report });
  if (sliceId === undefined) return resultOf(mergeDatasetState(state, dated(fragment), settings));
  const isApplied = withDatasetCode(() => datasetApplied(state, { ...settings, id: sliceId, pack: packId }, portal));
  const merged = mergeDatasetState(state, dated(fragment), {
    // As a start does, which always has the portal.
    materializePersonaMemberships: fragment.personaRoles !== undefined && Array.isArray(portal?.records),
    ...settings,
    receipt: sliceReceipt(fragment.provenance?.version, { patchRows, groupMetadata }, true),
    givenBase: true,
  });
  if (!isApplied) recordLostColumns(merged.state, { idColumnOf, rowKey });
  return resultOf(merged);
}

async function withOfflineResources(run) {
  const closers = [];
  let failure,
    result,
    failed = false;
  try {
    result = await run((resource, close = () => resource.closeRecordStorage()) => {
      closers.push(close);
      return resource;
    });
  } catch (error) {
    failed = true;
    failure = error;
  }
  const errors = [];
  for (const close of closers)
    try {
      close();
    } catch (error) {
      errors.push(error);
    }
  if (errors.length)
    throw new AggregateError(failed ? [failure, ...errors] : errors, 'Offline data resources failed to close', {
      cause: failure,
    });
  if (failed) throw failure;
  return result;
}

async function writeOfflineState(ownResource, source, outputPath, state) {
  let output = state;
  if (source && outputPath !== source.file) {
    const copied = await compactRecordGraph(state, outputPath + '.records', { stateOwner: outputPath });
    if (copied) {
      ownResource(copied, () => copied.session.close());
      output = copied.state;
    }
  }
  const destination =
    source?.file === outputPath ? source : await ownResource(new DataStore({ file: outputPath, state: output })).init();
  await destination.replaceState(output, {
    expectedDigest: destination.snapshotDigest(),
    cloneInput: false,
    returnSnapshot: false,
  });
}

const parseCount = (value, option) => {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(String(value))) throw new Error(`--${option} must be a non-negative integer`);
  const count = Number(value);
  if (!Number.isSafeInteger(count)) throw new Error(`--${option} is too large`);
  return count;
};

const parseCounts = (entries = []) => {
  const counts = {};
  for (const entry of entries) {
    const match = /^([A-Za-z]\w*)=(.+)$/.exec(entry);
    if (!match || ['__proto__', 'constructor', 'prototype'].includes(match[1]))
      throw new Error('--count must be NAME=N with a valid generator-defined name');
    if (Object.hasOwn(counts, match[1])) throw new Error(`Duplicate --count ${match[1]}`);
    counts[match[1]] = parseCount(match[2], `count ${match[1]}`);
  }
  return counts;
};

/** Validate data actions without resolving sources or opening state. */
export function validateDataCommand(subcommands, args) {
  const action = dataAction(subcommands, args);
  if (action === 'scaffold') parseCount(args.rows, 'rows');
  else parseCounts(args.count);
  return action;
}

/** Use the same project that selected the source, or load it here for callers supplying only parsed arguments. */
export async function runDataCommand(subcommands, args, project = undefined) {
  const action = validateDataCommand(subcommands, args);
  if (action === 'scaffold')
    return scaffoldDataCommand({
      profile: args.profile ?? 'smoke',
      state: args.state,
      out: args.out,
      seed: args.seed,
      source: args.source,
      solutionRoots: args['solution-root'] ?? [],
      datasets: hostedDatasets(args.hostedData ?? {}),
      rowsPerTable: parseCount(args.rows, 'rows'),
      resolution: args.resolution,
      facts: args.facts ?? commandFacts(args),
    });
  // A bare file name is a path here too, so a missing one is refused with the option that named it.
  const packModules = (args['pack-module'] ?? []).map((module) => path.resolve(module));
  assertPathOptions({ 'pack-module': packModules }, { 'pack-module': 'module' });
  if (args.project && !project) {
    const { loadProjectConfig } = await import('./project-config.mjs');
    project = await loadProjectConfig(args.project);
  }
  const counts = parseCounts(args.count);
  return generateDataCommand({
    pack: args.pack,
    profile: args.profile ?? 'deep',
    state: args.state,
    out: args.out,
    seed: args.seed,
    counts,
    project,
    materializePersonaMemberships: args['materialize-persona-memberships'] ?? false,
    source: args.source,
    solutionRoots: args['solution-root'],
    solutionOrder: args.solutionOrder,
    lcid: args.lcid,
    facts: args.facts ?? commandFacts(args),
    // A catalogue site's dataPacks (already absolute) come first, then --pack-module, as serve registers them.
    packModules: [...(args.catalogueDataPacks ?? []), ...packModules.map((module) => ({ module }))],
  });
}

/** The imported portal and Solution metadata of the selected source, as presets() gets them; empty without one. */
async function generationSources({ source, solutionRoots, order, lcid, facts }) {
  if (!source && !solutionRoots?.length) return {};
  const [{ importPortal }, { importSolutionData }, { discoverSolutionRoots }] = await Promise.all([
    import('./importer.mjs'),
    import('./solution-data.mjs'),
    import('./solution-roots.mjs'),
  ]);
  const portal = source ? await importPortal(path.resolve(source), facts) : undefined;
  const roots = solutionRoots ?? (await discoverSolutionRoots(path.resolve(source)));
  const metadata = await importSolutionData(
    roots.map((root) => path.resolve(root)),
    { order, lcid },
  );
  return { portal, metadata };
}

/**
 * `data generate`: load the pack, generate the profile, merge into --state and
 * write --out (default: --state, in place) with lock/digest/atomic replace.
 */
async function generateDataCommand({
  pack: packId,
  profile = 'deep',
  state: statePath,
  out,
  seed,
  counts = {},
  project,
  packModules = [],
  materializePersonaMemberships = false,
  source: portalSource,
  solutionRoots,
  solutionOrder,
  lcid,
  facts,
} = {}) {
  return withOfflineResources(async (ownResource) => {
    if (!packId) throw new Error('--pack is required');
    if (!statePath) throw new Error('--state is required');
    if (materializePersonaMemberships && !portalSource)
      throw new Error('Persona memberships require the selected portal source (--source, --site or --project).');
    const inputPath = path.resolve(statePath);
    const outputPath = path.resolve(out ?? statePath);
    const packs = await discoverPacks({ project, explicit: packModules });
    const pack = packs.find((candidate) => candidate.id === packId);
    if (!pack)
      throw datasetError(
        DATASET_ERRORS.packUnknown,
        `Unknown data pack '${packId}'. Available: ${nameList(packs.map((p) => p.id))}`,
      );
    if (typeof pack.dataset !== 'function') throw new Error(`Data pack '${packId}' does not provide dataset()`);
    assertDatasetProfile(pack, profile);
    await assertOfflineState(outputPath, { operation: 'generating data' });
    if (outputPath !== inputPath) await assertOfflineState(inputPath, { operation: 'generating data' });
    const started = performance.now();
    const source = await ownResource(new DataStore({ file: inputPath })).init();
    // The command owns this input. The merge makes one private copy, sharing
    // immutable record pages instead of materializing complete row arrays.
    const input = source.state;
    const { portal, metadata } = await generationSources({
      source: portalSource,
      solutionRoots,
      order: solutionOrder,
      lcid,
      facts,
    });
    const context = source.recordContext();
    const supplied = finishRecordSources(
      await pack.dataset({ profile, seed, counts, portal, metadata, records: context.records }),
    );
    withDatasetCode(() => validateDatasetBody(supplied, 'Dataset'));
    const fragment = withDates(supplied, context, { pack: packId, mappings: input.mappings });
    const library = presetLibrary({ packs: [pack] });
    const basePreset = fragment.base ? resolvePreset(input, fragment.base, library, context) : null;
    if (fragment.base && !basePreset) throw new Error(`Base preset '${fragment.base}' is unavailable`);
    const { state: output, report } = mergeDatasetState(
      input,
      fragment,
      {
        basePreset,
        packId,
        materializePersonaMemberships,
        portal,
      },
      (value) => cloneStateData(value, { forkTables: true }),
    );
    const generatedMs = performance.now() - started;
    // Re-check immediately before writing; the store applies its own lock and
    // digest checks (mirage/docs/state-storage.md#write-integrity).
    await assertOfflineState(outputPath, { operation: 'generating data' });
    await writeOfflineState(ownResource, source, outputPath, output);
    return {
      written: outputPath,
      pack: packId,
      profile,
      seed: fragment.provenance?.seed ?? seed ?? null,
      base: fragment.base ?? null,
      rows: Object.fromEntries(
        Object.entries(report.generated).filter(([, entry]) => entry.added || entry.alreadyPresent || entry.patched),
      ),
      baseRowsAdded: Object.values(report.base).reduce((sum, entry) => sum + entry.added, 0),
      addedPermissions: report.addedPermissions,
      addedPlugins: report.addedPlugins,
      addedMemberships: report.addedMemberships,
      measures: fragment.provenance?.measures ?? null,
      elapsedMs: Math.round(performance.now() - started),
      generationMs: Math.round(generatedMs),
    };
  });
}

// Only permanent datasets supply lookup targets. Read the stored rows so that local edits and deletions count,
// and keep at most as many references per table as the scaffold can use, including on paged tables.
function scaffoldReferences(state) {
  const details = state.provenance?.datasetSliceDetails;
  const temporary = sliceOrder(state).filter((id) => details[id].options?.temporary);
  const supplied = suppliedRows(state, temporary);
  const byTable = new Map();
  return (table, count) => {
    if (byTable.has(table)) return byTable.get(table);
    const references = [];
    byTable.set(table, references);
    if (!sliceOrder(state).some((id) => own(details[id].added.supplied, table))) return references;
    const key = idColumnOf(state, table);
    const nameColumn = own(state.mappings, table)?.nameColumn;
    for (const row of readRecordValues(own(state.tables, table) ?? [])) {
      const id = own(row, key);
      if (!id || Number(row.statecode?.value ?? row.statecode ?? 0) !== 0 || !supplied(table, rowKey(id))) continue;
      const name = nameColumn && own(row, nameColumn);
      references.push({ id, logical_name: table, ...(typeof name === 'string' ? { name } : {}) });
      if (references.length === count) break;
    }
    return references;
  };
}

function mergeScaffoldTables(output, scaffold, metadata) {
  const rows = {};
  for (const [table, generated] of Object.entries(scaffold.tables)) {
    if (!own(output.mappings, table) && own(metadata.mappings, table)) {
      const { fieldMetadata: _fields, schemaComplete: _complete, ...mapping } = own(metadata.mappings, table); // NOSONAR: binding is excluded from the rest object or is a placeholder
      output.mappings[table] = cloneStateData(mapping);
    } else if (!own(output.mappings, table))
      // Tables the solution layers do not define get the conventional mapping of their rows, the web role memberships the
      // platform's.
      output.mappings[table] = SITE_MEMBERSHIPS.includes(table)
        ? membershipMapping(table, { idColumn: own(scaffold.idColumns, table) })
        : { entitySet: `${table}s`, idColumn: own(scaffold.idColumns, table), relationships: {}, inferred: true };
    // The generated rows have the key of the Solution metadata, as at a start, where another one is refused too.
    if (generated.length) assertGeneratedKey(output, table, own(scaffold.idColumns, table), 'the scaffold');
    const key = own(output.mappings, table)?.idColumn ?? own(scaffold.idColumns, table);
    const existing = own(output.tables, table) ?? (output.tables[table] = []);
    // An existing row without the key never hides a generated row without it.
    const ids = existingKeys(existing, key, '');
    // Generated rows are tested against the table as it is before this merge.
    const fresh = generated.filter((row) => !ids.has(own(row, key)));
    batchRecordEdits(existing, () => {
      for (const row of fresh) existing.push(cloneStateData(row));
    });
    rows[table] = { added: fresh.length, alreadyPresent: generated.length - fresh.length };
  }
  return rows;
}

function mergeScaffoldMemberships(output, scaffold) {
  const memberships = (output.simulator.contactRoles ??= []);
  const seen = new Set(memberships.map((entry) => `${rowKey(entry.contactId)}:${rowKey(entry.roleId)}`));
  let addedMemberships = 0;
  for (const entry of scaffold.contactRoles) {
    const key = `${rowKey(entry.contactId)}:${rowKey(entry.roleId)}`;
    if (seen.has(key)) continue;
    memberships.push(cloneStateData(entry));
    seen.add(key);
    addedMemberships++;
  }
  return addedMemberships;
}

/**
 * `data scaffold`: generate the schema-driven scaffold (lib/scaffold-data.mjs)
 * for the portal at --source and merge it additively by primary key into
 * --state (bootstrapped from the portal and its solution metadata when the
 * file does not exist yet), writing --out with lock/digest/atomic replace.
 */
export async function scaffoldDataCommand({
  profile = 'smoke',
  state: statePath,
  out,
  seed,
  source,
  solutionRoots = [],
  datasets = [],
  rowsPerTable,
  resolution,
  facts,
} = {}) {
  return withOfflineResources(async (ownResource) => {
    if (!statePath) throw new Error('--state is required');
    if (!source) throw new Error('A portal source is required (--site/--env, --project or --source)');
    const [
      { importPortal },
      { importSolutionData, applySolutionData },
      { discoverSolutionRoots },
      { scaffoldData },
      { initialState },
    ] = await Promise.all([
      import('./importer.mjs'),
      import('./solution-data.mjs'),
      import('./solution-roots.mjs'),
      import('./scaffold-data.mjs'),
      import('./bootstrap.mjs'),
    ]);
    const inputPath = path.resolve(statePath);
    const outputPath = path.resolve(out ?? statePath);
    await assertOfflineState(outputPath, { operation: 'scaffolding data' });
    if (outputPath !== inputPath) await assertOfflineState(inputPath, { operation: 'scaffolding data' });
    const started = performance.now();
    const sourceDir = path.resolve(source);
    const portal = await importPortal(sourceDir, facts);
    const roots = solutionRoots.length
      ? solutionRoots.map((root) => path.resolve(root))
      : await discoverSolutionRoots(sourceDir);
    const metadata = await importSolutionData(roots);
    let input, sourceStore;
    let bootstrapped = false;
    try {
      await fs.access(inputPath);
      sourceStore = await ownResource(new DataStore({ file: inputPath })).init();
      input = sourceStore.snapshot(undefined, { forkTables: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      input = applySolutionData(initialState(portal, { metadata }), metadata);
      bootstrapped = true;
    }
    // Both bootstrap and snapshot produced a private graph owned by this command.
    const output = input;
    output.tables ??= {};
    output.mappings ??= {};
    output.permissions ??= [];
    output.simulator ??= {};
    // A file can replace values on existing rows. Only a new state takes startup files here. A kept state
    // supplies its own datasets until the next start or refresh.
    if (bootstrapped && datasets.length)
      await applyStartupDatasets(output, datasets, {
        portal,
        metadata,
        packs: [],
        records: { time: stateSeedTime(output, systemClock.now()) },
      });
    const scaffold = scaffoldData({
      portal,
      schema: metadata.schema,
      profile,
      datasetReferences: scaffoldReferences(output),
      ...(seed ? { seed } : {}),
      ...(rowsPerTable !== undefined ? { rowsPerTable } : {}),
    });
    const rows = mergeScaffoldTables(output, scaffold, metadata);
    const addedMemberships = mergeScaffoldMemberships(output, scaffold);
    output.provenance = { ...output.provenance, scaffold: { ...scaffold.report, source: sourceDir } };
    await assertOfflineState(outputPath, { operation: 'scaffolding data' });
    await writeOfflineState(ownResource, sourceStore, outputPath, output);
    return {
      written: outputPath,
      bootstrapped,
      profile,
      report: scaffold.report,
      rows,
      addedMemberships,
      source: sourceDir,
      solutionRoots: roots,
      resolution: resolution ?? { kind: 'source', solutionRoots: solutionRoots.length ? 'explicit' : 'discovered' },
      elapsedMs: Math.round(performance.now() - started),
    };
  });
}
