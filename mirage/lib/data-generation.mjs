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
import { mergeDatasetPermissions } from './dataset-permissions.mjs';
import { restoreConfiguredRules } from './permission-source.mjs';
import { assertPermissionList } from './permission-shape.mjs';
import { assertLocalRoles } from './local-permission-roles.mjs';
import { assertDatasetProfile, datasetApplied, datasetVersion, startupDataset } from './startup-dataset.mjs';
import { finishRecordSources } from './record-sources.mjs';
import { sliceDrift, sliceOptions, sliceRecorder } from './dataset-receipt.mjs';
import { restoreReferencedRows, restoreRulePosition, retireDataset } from './dataset-refresh.mjs';
import { DATASET_ERRORS, datasetError, nameList, withCopyableFragment, withDatasetCode } from './dataset-error.mjs';
import { assertOfflineState } from './offline-state.mjs';
import { discoverPacks, presetLibrary } from './preset-registry.mjs';
import { resolvePreset } from './presets.mjs';
import { fieldIndexFromMappings, formatViolations, schemaViolations } from './schema-validation.mjs';
import { validatePersonaCatalog, mergePersonaCatalogs } from './persona-catalog.mjs';
import { membershipsForRoles, portalWebRoles } from './permissions.mjs';
import { SITE_MEMBERSHIPS } from './platform-tables.mjs';
import { grantContactRoles, membershipMapping } from './site-tables.mjs';
import { assertDatasetAlternateKeys, snapshotSolutionKeys } from './alternate-key-values.mjs';
import { nextRowVersion, stampSeededVersions } from './dataverse-changes.mjs';
import { guidKey } from './dataverse-values.mjs';
import { cloneStateData } from './state-clone.mjs';
import {
  appendStoredRecord,
  batchRecordEdits,
  pagedRecordsOf,
  readRecordValues,
  rowVersionFloor,
} from './record-tables.mjs';
import { compactRecordGraph } from './record-compaction.mjs';
import { takeSeeds } from './record-date-log.mjs';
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

/** Merge mappings: generated definitions under existing (explicit edits win). */
function mergeMappings(target, mappings = {}) {
  for (const [table, mapping] of Object.entries(mappings)) {
    const existing = own(target, table);
    if (!existing) target[table] = clone(mapping);
    else if (existing.userConfigured !== true)
      target[table] = {
        ...clone(mapping),
        ...clone(existing),
        relationships: { ...clone(mapping.relationships ?? {}), ...clone(existing.relationships ?? {}) },
      };
  }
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

// The table that takes `rows`. Rows a pack streamed into paged storage (`records.table()`) keep the whole table there.
function targetRows(state, table, rows, idColumn) {
  const current = own(state.tables, table),
    paged = pagedRecordsOf(rows);
  if (current && (!paged || pagedRecordsOf(current))) return current;
  const target = paged ? paged.session.from(current ?? [], { primaryKey: idColumn }) : [];
  state.tables[table] = target;
  return target;
}

/** Existing rows win unless a fragment explicitly patches the supplied fields. */
function mergeRows(state, tables = {}, report, { patchRows = false, recorder, patches } = {}) {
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
        if (id == null)
          throw datasetError(
            DATASET_ERRORS.keyMissing,
            `Cannot merge ${table} row without ${idColumn} (row ${index} of the supplied rows).`,
            { table, row: index, idColumn },
          );
        const outcome = write(id, row, index);
        entry[outcome]++;
        if (outcome === 'added') recorder?.row(table, rowKey(id));
        index++;
      }
    });
  }
}

function mergeDatasetCatalog(result, fragment, basePreset, packId, groupMetadata) {
  let catalog = result.personaCatalog;
  if (basePreset?.personaCatalog !== undefined)
    catalog = mergePersonaCatalogs(
      catalog,
      validatePersonaCatalog(basePreset.personaCatalog, `Preset ${basePreset.id ?? basePreset.name ?? 'base'}`),
    );
  if (fragment.personaCatalog !== undefined)
    catalog = mergePersonaCatalogs(
      catalog,
      validatePersonaCatalog(fragment.personaCatalog, `Dataset ${packId ?? 'pack'}`),
      { groupMetadata },
    );
  if (catalog !== undefined) result.personaCatalog = validatePersonaCatalog(catalog, 'Merged state');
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

function materializeDatasetMemberships(result, fragment, basePreset, portal) {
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
  const assignments = membershipsForRoles(portal, descriptors);
  if (!assignments.length) return 0;
  const memberships = result.simulator?.contactRoles ?? [];
  const seen = new Set(memberships.map((entry) => `${normalizeId(entry.contactId)}:${normalizeId(entry.roleId)}`));
  let addedMemberships = 0;
  for (const assignment of assignments) {
    const key = `${assignment.contactId}:${assignment.roleId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    addedMemberships++;
  }
  grantContactRoles(portal, result, assignments);
  return addedMemberships;
}

/** Every `{ id, logical_name }` lookup in the listed tables resolves to a row. */
export function findDanglingLookups(
  state = requiredArgument('findDanglingLookups(state)', 'a runtime state'),
  tables = Object.keys(state.tables ?? {}),
) {
  const indexes = new Map();
  const has = (table, id) => {
    if (!indexes.has(table)) indexes.set(table, existingKeys(own(state.tables, table) ?? [], idColumnOf(state, table)));
    return indexes.get(table).has(id);
  };
  const dangling = [];
  for (const table of tables)
    for (const row of readRecordValues(own(state.tables, table) ?? []))
      for (const [field, value] of Object.entries(row))
        if (
          value &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          value.logical_name &&
          value.id != null &&
          !has(String(value.logical_name).toLowerCase(), value.id)
        )
          dangling.push({
            table,
            id: own(row, idColumnOf(state, table)),
            field,
            target: value.logical_name,
            value: value.id,
          });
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

function recordDataset(result, fragment, { packId = 'pack', sliceId, receipt }, pluginIds) {
  const provenance = clone(fragment.provenance ?? {});
  const source = (result.provenance ??= {});
  if (sliceId === undefined) {
    source.dataPacks = { ...source.dataPacks, [packId]: provenance };
    return;
  }
  // Keep the first slice visible to older consumers without replacing pack or earlier slice metadata.
  if (!Object.hasOwn(source.dataPacks ?? {}, packId))
    source.dataPacks = { ...source.dataPacks, [packId]: clone(provenance) };
  source.datasetSlices = [...(source.datasetSlices ?? []), sliceId];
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

function assertDatasetLookups(result, fragment) {
  const dangling = findDanglingLookups(result, Object.keys(fragment.tables ?? {}));
  if (!dangling.length) return;
  const lookups = dangling
    .slice(0, 5)
    .map((entry) => ({ ...entry, row: fragmentRowIndex(result, fragment, entry) }))
    .map((entry) => ({
      ...entry,
      text:
        `${entry.table}(${entry.id}).${entry.field} -> ${entry.target}(${entry.value})` +
        (entry.row === undefined ? '' : ` [row ${entry.row}]`),
    }));
  const more = dangling.length > lookups.length ? `, and ${dangling.length - lookups.length} more` : '';
  throw datasetError(
    DATASET_ERRORS.lookup,
    `Generated data has ${dangling.length} unresolved lookup(s): ${lookups.map(({ text }) => text).join(', ')}${more}`,
    { lookups: lookups.map(({ text: _text, ...entry }) => entry) },
  );
}

// Generated rows of schema-complete tables must match the bootstrapped
// field list and option sets (mapping.fieldMetadata of Web API tables).
function assertDatasetSchema(result, fragment) {
  const violations = schemaViolations(fragment.tables ?? {}, fieldIndexFromMappings(result.mappings), {
    idColumn: (table) => idColumnOf(result, table),
  }).map((entry) => ({ ...entry, row: fragmentRowIndex(result, fragment, { ...entry, id: entry.sample }) }));
  if (!violations.length) return;
  const lines = formatViolations(violations).map((line, index) => `${line} [first row ${violations[index].row}]`);
  throw datasetError(
    DATASET_ERRORS.schema,
    `Generated data does not match the bootstrapped schema:\n${lines.join('\n')}`,
    { violations },
  );
}

/**
 * Merge a pack dataset fragment (and its base preset, when named) into a copy
 * of `state`. Returns { state, report }.
 */
const mergeDatasetState = (state, fragment, ...rest) =>
  withDatasetCode(() => withCopyableFragment(fragment, () => mergeFragment(state, fragment, ...rest)));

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
  // Only a startup dataset is recorded in full: its receipt is what drift checks and refreshes read.
  const recorder = options.receipt && sliceRecorder(result);
  const report = {
    base: {},
    generated: {},
    addedPlugins: 0,
    addedPermissions: 0,
    addedMemberships: 0,
    schemaViolations: 0,
  };
  if (sliceId && datasetApplied(result, { id: sliceId, pack: packId, additivePermissions }, portal))
    return { state: result, report };
  result.tables ??= {};
  const selected = new Set([
    ...Object.keys(basePreset?.tables ?? {}),
    ...Object.keys(fragment.tables ?? {}),
    ...Object.keys(basePreset?.mappings ?? {}),
    ...Object.keys(fragment.mappings ?? {}),
  ]);
  if (basePreset) {
    mergeMappings(result.mappings, basePreset.mappings);
    mergeRows(result, basePreset.tables, report.base, { recorder });
  }
  // A fragment's named base seeds the same way as the profile's startup preset.
  const seeds = captureSeeds?.(result, selected);
  mergeMappings(result.mappings, fragment.mappings);
  mergeRows(result, fragment.tables, report.generated, { patchRows, recorder, patches: options.patches });
  if (recorder) {
    const added = (table) => recorder.keys(table);
    takeSeeds(result, basePreset, { added });
    takeSeeds(result, fragment, { added, patched: patchRows === true });
  }
  assertDatasetAlternateKeys(result.mappings, result.tables, selected, result.settings?.collation, seeds);
  mergeDatasetCatalog(result, fragment, basePreset, packId, groupMetadata);
  const pluginIds = mergeDatasetPlugins(result, fragment.plugins);
  report.addedPlugins = pluginIds.length;
  restoreConfiguredRules(result);
  report.addedPermissions = mergeDatasetPermissions(result, fragment.permissions, basePreset?.permissions, {
    sliceId,
    additivePermissions,
    portal,
  });
  assertDatasetLookups(result, fragment);
  assertDatasetSchema(result, fragment);
  if (materializePersonaMemberships)
    report.addedMemberships = materializeDatasetMemberships(result, fragment, basePreset, portal);
  const receipt = recorder && { ...options.receipt, added: recorder.additions(result) };
  recordDataset(result, fragment, { ...options, receipt }, pluginIds);
  return { state: result, report };
}

// The caller owns a private startup snapshot (paged tables fork their immutable pages).
// All slices publish with that snapshot, so a failed later generator leaves no earlier receipt.
export async function applyStartupDatasets(state, datasets, sources) {
  const batch = { versionsInitialized: false, validatedTables: new WeakMap() };
  for (const item of datasets) {
    if (datasetApplied(state, item, sources.portal)) continue;
    const loaded = await loadDataset(state, item, sources, batch.validatedTables);
    applyDataset(state, item, loaded, sources.portal, batch);
  }
}

// The dates of a fragment as its rows are stored: `$time` values, and `asOf` (record-date-seeds.mjs).
const withDates = (fragment, context, options) =>
  withDatasetCode(() => context?.time?.prepare(fragment, options) ?? fragment);

async function loadDataset(
  state,
  item,
  { packs, library, records, portal, metadata, refuseContradictingRoles },
  validatedTables,
) {
  const {
    packId,
    fragment: supplied,
    version,
  } = await startupDataset(packs, item, { portal, metadata, records: records?.records });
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
  return { packId, fragment, version, basePreset, runtime: Boolean(records) };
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

function applyDataset(state, item, { packId, fragment, version, basePreset, runtime }, portal, batch) {
  const { id, patchRows, groupMetadata, additivePermissions } = item;
  const patches = runtime ? new Map() : undefined;
  const { report } = mergeDatasetState(
    state,
    fragment,
    {
      packId,
      basePreset,
      portal,
      sliceId: id,
      patchRows,
      patches,
      validatedTables: batch?.validatedTables,
      groupMetadata,
      additivePermissions,
      materializePersonaMemberships: fragment.personaRoles !== undefined,
      receipt: { ...(version === undefined ? {} : { version }), options: sliceOptions(item) },
    },
    (value) => value,
    snapshotSolutionKeys,
  );
  if (runtime) {
    for (const { floor } of patches.values()) if (floor) state.rowVersion = Math.max(state.rowVersion ?? 0, floor);
    stampDatasetAdditions(state, report, batch);
    stampPatchedVersions(state, patches);
  }
  return report;
}

/** Findings for the applied datasets that the loaded packs or the profile now define differently. */
export async function datasetDrift(state, datasets, { packs, portal, metadata }) {
  const findings = [];
  for (const item of datasets) {
    const receipt = state.provenance?.datasetSliceDetails?.[item.id];
    if (!receipt || !state.provenance.datasetSlices?.includes(item.id)) continue;
    let version;
    // A slice applied without a version has nothing to compare, so its generator does not run.
    if ((receipt.version ?? receipt.provenance?.version) !== undefined)
      try {
        version = await datasetVersion(packs, item, { portal, metadata });
      } catch (error) {
        findings.push({
          code: 'DATASET_VERSION_UNAVAILABLE',
          severity: 'warning',
          dataset: item.id,
          pack: receipt.packId ?? null,
          message: `The current version of dataset '${item.id}' could not be read: ${error.message} The state keeps the stored data.`,
        });
      }
    const drift = sliceDrift(item.id, receipt, { version, options: sliceOptions(item) });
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
 * the loaded pack now answers. The slice keeps its place in the order. Local edits of its rows and rules are lost;
 * a row that other data still refers to stays, and is named in the report.
 */
export async function refreshDataset(state, item, sources) {
  const { id } = item;
  datasetApplied(state, item, sources.portal);
  const order = [...state.provenance.datasetSlices];
  const loaded = await loadDataset(state, item, sources);
  withDatasetCode(() => validateDatasetPlugins(loaded.fragment.plugins));
  const patches = (item.patchRows ?? loaded.fragment.patchRows) === true;
  const retired = withDatasetCode(() =>
    retireDataset(state, id, { fragment: loaded.fragment, patches, portal: sources.portal, idColumnOf, rowKey }),
  );
  updateSliceMappings(state, loaded.fragment.mappings, retired.mappings);
  const report = applyDataset(state, item, loaded, sources.portal);
  const kept = restoreReferencedRows(state, id, retired.dropped, { idColumnOf, rowKey });
  state.provenance.datasetSlices = order;
  restoreRulePosition(state, id, retired.ruleIndex);
  return {
    id,
    pack: loaded.packId,
    version: loaded.version ?? null,
    previousVersion: retired.version ?? null,
    added: Object.fromEntries(Object.entries(report.generated).map(([table, counts]) => [table, counts.added])),
    removed: retired.counts,
    ...(kept.length ? { keptRows: kept } : {}),
    // An earlier toolkit did not record the rows, so rows that the new version dropped could not be found.
    ...(retired.recorded ? {} : { incomplete: true }),
  };
}

// A mapping that the slice introduced takes the new definition; columns found elsewhere stay.
function updateSliceMappings(state, mappings = {}, introduced) {
  for (const [table, mapping] of Object.entries(mappings)) {
    const existing = own(state.mappings, table);
    if (!existing || existing.userConfigured === true || !introduced.has(table)) continue;
    state.mappings[table] = {
      ...existing,
      ...clone(mapping),
      relationships: { ...existing.relationships, ...clone(mapping.relationships ?? {}) },
    };
  }
}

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
  const settings = options?.basePreset ? { ...options, basePreset: dated(options.basePreset) } : options;
  return mergeDatasetState(state, dated(fragment), settings);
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
      rowsPerTable: parseCount(args.rows, 'rows'),
      resolution: args.resolution,
      dataModel: args.dataModel ?? args['data-model'],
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
    dataModel: args.dataModel ?? args['data-model'],
    // A catalogue site's dataPacks (already absolute) come first, then --pack-module, as serve registers them.
    packModules: [...(args.catalogueDataPacks ?? []), ...packModules.map((module) => ({ module }))],
  });
}

/** The imported portal and Solution metadata of the selected source, as presets() gets them; empty without one. */
async function generationSources({ source, solutionRoots, order, lcid, dataModel }) {
  if (!source && !solutionRoots?.length) return {};
  const [{ importPortal }, { importSolutionData }, { discoverSolutionRoots }] = await Promise.all([
    import('./importer.mjs'),
    import('./solution-data.mjs'),
    import('./solution-roots.mjs'),
  ]);
  const portal = source ? await importPortal(path.resolve(source), { dataModel }) : undefined;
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
  dataModel,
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
      dataModel,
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
  rowsPerTable,
  resolution,
  dataModel,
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
    const portal = await importPortal(sourceDir, { dataModel });
    const roots = solutionRoots.length
      ? solutionRoots.map((root) => path.resolve(root))
      : await discoverSolutionRoots(sourceDir);
    const metadata = await importSolutionData(roots);
    const scaffold = scaffoldData({
      portal,
      schema: metadata.schema,
      profile,
      ...(seed ? { seed } : {}),
      ...(rowsPerTable !== undefined ? { rowsPerTable } : {}),
    });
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
