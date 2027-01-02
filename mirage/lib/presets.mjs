import { assertKnownOptions } from './known-options.mjs';
import { requiredArgument } from './required-argument.mjs';
import { resetDatasetSlices } from './dataset-slices.mjs';
import { isDeepStrictEqual } from 'node:util';
import { seedPresetBody } from './preset-defaults.mjs';
import { validatePersonaCatalog } from './persona-catalog.mjs';
import { cloneStateData } from './state-clone.mjs';
import { nameChoices } from './close-matches.mjs';
import { assertSameIdentity, keySource, presetStatements, takeStatements } from './mapping-statements.mjs';
import { declaredColumns } from './model-driven-storage.mjs';
import { pagedRecordsOf } from './record-tables.mjs';
import { sourceRecordId } from './source-record-id.mjs';
import {
  GENERATED_PRESET,
  LAZY_PRESET,
  OWNED_PRESET,
  PRESET_BODY,
  STAMPED_PRESET,
  defineLazyPreset,
  discoverPacks,
  genericPresets,
  packMatches,
  packPresetEntries,
  presetDescriptor,
  presetLibrary,
} from './preset-registry.mjs';

const clone = cloneStateData;
const hasOwn = (object, key) => object != null && typeof object === 'object' && Object.hasOwn(object, key);

/**
 * The public library contains generic presets only. Project packs are supplied
 * explicitly to the portal library; never import adjacent project code at startup.
 */
const defaultPacks = Object.freeze(await discoverPacks());

/**
 * Compatibility library: generic presets plus every discovered pack, without
 * portal filtering, so stored builtin descriptors remain resolvable. Bodies are
 * memoized lazy getters; use `presetDescriptor` to read names cheaply.
 */
export const builtinPresets = presetLibrary({ packs: defaultPacks });

const lazyMeta = (library, id) =>
  hasOwn(library, id) ? (Object.getOwnPropertyDescriptor(library, id).get?.[LAZY_PRESET] ?? null) : null;
const instantiatePreset = (library, id, context) => {
  const get = Object.getOwnPropertyDescriptor(library, id)?.get;
  const stamp = context?.time?.stampOf(get?.[LAZY_PRESET]?.pack ?? null);
  if (get?.[OWNED_PRESET]) return get[OWNED_PRESET](context && { records: context.records }, stamp);
  const body = stamp && get?.[STAMPED_PRESET] ? get[STAMPED_PRESET](stamp) : library[id];
  return cloneStateData(body, { forkTables: Boolean(context?.records) });
};
const compactDescriptor = (name, description, configurationPreset) => ({
  builtin: true,
  builtinVersion: 1,
  ...(configurationPreset ? { configurationPreset } : {}),
  name,
  description,
});
const bodyKeys = [
  'tables',
  'mappings',
  'permissions',
  'plugins',
  'settings',
  'identity',
  'endpoints',
  'personaRoles',
  'contactRoles',
  'personaCatalog',
];
const isCompactDescriptor = (preset) => preset?.builtin === true && !bodyKeys.some((key) => hasOwn(preset, key));

/** Refresh generated library entries; explicitly edited presets and mappings remain authoritative. */
export function resolvePreset(
  state = requiredArgument('resolvePreset(state, name)', 'a runtime state'),
  name,
  generatedPresets = builtinPresets,
  context,
) {
  assertKnownOptions('resolvePreset(state, name, generatedPresets, context)', context, ['records', 'time']);
  const preset = presetOf(state, name, generatedPresets, context);
  if (!preset || !context?.time) return preset;
  return context.time.prepare(preset, {
    pack: lazyMeta(generatedPresets, name)?.pack ?? null,
    mappings: state.mappings,
    identify: (table, index) => presetRowId(table, name, index),
  });
}

/* NOSONAR */ function presetOf(state, name, generatedPresets, context) {
  const copySaved = (value) => cloneStateData(value, { forkTables: Boolean(context?.records) });
  const saved = hasOwn(state.presets, name) ? state.presets[name] : undefined;
  const generatedHas = hasOwn(generatedPresets, name);
  // Explicit project packs are absent from the compatibility library; their
  // stored descriptors resolve from the supplied portal library instead.
  let library = null;
  if (hasOwn(builtinPresets, name)) library = builtinPresets;
  else if (generatedHas && saved?.builtin === true && saved.userConfigured !== true) library = generatedPresets;
  if (
    saved?.userConfigured === true ||
    !library ||
    (saved && saved.builtin !== true && !isDeepStrictEqual(saved, library[name]))
  ) {
    if (saved) {
      if (!library && isCompactDescriptor(saved)) return null;
      assertSavedMappings(saved, state, name);
      return copySaved(saved);
    }
    return generatedHas ? instantiatePreset(generatedPresets, name, context) : null;
  }
  const result = instantiatePreset(generatedHas ? generatedPresets : library, name, context);
  if (!result) return saved ? copySaved(saved) : null;
  applyExistingMappings(result, state, name);
  return result;
}

function assertPresetIdentity(state, name, entity, mapping) {
  assertSameIdentity(
    entity,
    { mapping: state.mappings[entity], source: (property) => keySource(state, entity, property) },
    { mapping, source: () => `the preset '${name}'` },
  );
}

// A saved preset is compared with the Solutions as one of a pack is, but for the mappings that were edited in /_sim/.
function assertSavedMappings(saved, state, name) {
  for (const [entity, mapping] of Object.entries(saved.mappings ?? {})) {
    const existing = state.mappings?.[entity];
    if (!existing?.metadataSources?.length || existing.userConfigured === true || mapping?.userConfigured === true)
      continue;
    assertPresetIdentity(state, name, entity, presetStatements(mapping));
  }
}

function applyExistingMappings(result, state, name) {
  for (const [entity, mapping] of Object.entries(result.mappings ?? {})) {
    const existing = state.mappings?.[entity];
    if (existing?.userConfigured === true) result.mappings[entity] = clone(existing);
    else if (existing?.metadataSources?.length && !mapping.metadataSources?.length) {
      assertPresetIdentity(state, name, entity, mapping);
      const { fields, ...imported } = clone(existing);
      takeStatements(imported, mapping);
      const declared = declaredColumns(fields);
      result.mappings[entity] = {
        ...mapping,
        ...imported,
        ...(Object.keys(declared).length ? { fields: declared } : {}),
        relationships: {
          ...mapping.relationships,
          ...clone(existing.relationships),
        },
      };
    }
  }
}

/** Builtin bodies are generated on demand; explicit custom presets remain complete. */
export function compactBuiltinPresets(presets, library = builtinPresets) {
  if (!presets || Array.isArray(presets) || typeof presets !== 'object') return presets;
  return Object.fromEntries(
    Object.keys(presets).map((id) => {
      // Lazy library entries (bootstrap/pack presets) compact without
      // generating their bodies.
      const lazy = lazyMeta(presets, id);
      if (lazy) return [id, compactDescriptor(lazy.name, lazy.description, lazy.configurationPreset)];
      const preset = presets[id];
      if (
        hasOwn(library, id) &&
        preset?.userConfigured !== true &&
        (preset?.builtin === true || isDeepStrictEqual(preset, library[id]))
      ) {
        const meta = presetDescriptor(library, id);
        return [
          id,
          compactDescriptor(
            preset?.name ?? meta.name,
            preset?.description ?? meta.description,
            preset?.configurationPreset ?? meta.configurationPreset,
          ),
        ];
      }
      return [id, preset];
    }),
  );
}

const presetRowId = (table, name, index) => sourceRecordId(table, `preset:${name}:${index}`);
/**
 * Gives every row of a resolved preset without an ID one, so it can be opened, changed and deleted. The ID follows from
 * the preset, the table and the position of the row: applying the preset again makes the same row.
 */
export function identifyPresetRows(name, preset, mappings) {
  for (const [entity, rows] of Object.entries(preset.tables ?? {})) {
    // As DataStore.resolveMapping names the ID of a table without a mapping.
    const { idColumn = `${entity}id` } = preset.mappings?.[entity] ?? mappings?.[entity] ?? {};
    // Paged rows were written by a store, which gave each its ID.
    if (!Array.isArray(rows) || pagedRecordsOf(rows)) continue;
    for (const [index, row] of rows.entries())
      if (row && !String(row[idColumn] ?? '').trim())
        rows[index] = { ...row, [idColumn]: presetRowId(entity, name, index) };
  }
}

// The tables whose rows register code or change what a registered operation runs (dataverse-plugin-registration.mjs,
// dataverse-workflows.mjs workflowsWithActivation).
const REGISTRATION_TABLES = [
  'pluginassembly',
  'plugintype',
  'sdkmessageprocessingstep',
  'sdkmessageprocessingstepimage',
  'serviceendpoint',
  'customapi',
  'workflow',
];

/**
 * The registrations that applying a preset adds, for a report that applies nothing. `generated` says that only the
 * factory of the preset knows its rows: that factory, which may build a whole data set, runs with `run` alone.
 */
export function presetRegistrations(library, id, { run = false } = {}) {
  const { get, value } = Object.getOwnPropertyDescriptor(library, id) ?? {};
  const generated = get?.[GENERATED_PRESET] === true;
  if (generated && !run) return { tables: {}, generated };
  const body = generated ? library[id] : (get?.[PRESET_BODY]?.() ?? value);
  const tables = {};
  for (const table of REGISTRATION_TABLES)
    if (body?.tables?.[table]) tables[table] = structuredClone([...body.tables[table]]);
  identifyPresetRows(id, { tables });
  return { tables, generated };
}

/** Apply a resolved preset's state sections in place (DataStore transaction body). */
export function applyPresetSections(state, preset, { owned = false, stays } = {}) {
  const copy = owned ? (value) => value : clone;
  if (preset.personaCatalog !== undefined)
    state.personaCatalog = validatePersonaCatalog(
      preset.personaCatalog,
      `Preset ${preset.id ?? preset.name ?? 'unnamed'}`,
    );
  if (preset.tables) applyPresetTables(state, preset.tables, copy);
  if (preset.mappings) Object.assign(state.mappings, copy(preset.mappings));
  resetDatasetSlices(state, preset, stays);
  applyPresetSectionsByKey(state, preset, copy);
  if (preset.settings) Object.assign(state.settings, copy(preset.settings));
  applyPresetSimulator(state, preset, copy);
  return state;
}

function applyPresetTables(state, tables, copy) {
  for (const [entity, rows] of Object.entries(tables)) state.tables[entity] = copy(rows);
}

function applyPresetSectionsByKey(state, preset, copy) {
  for (const key of ['plugins', 'permissions']) if (preset[key]) state[key] = copy(preset[key]);
}

function applyPresetSimulator(state, preset, copy) {
  if (preset.identity) {
    state.simulator ??= {};
    state.simulator.identity = copy(preset.identity);
  }
  if (preset.endpoints) {
    state.simulator ??= {};
    state.simulator.endpoints = copy(preset.endpoints);
  }
}

/**
 * Presets stored in a newly bootstrapped state: `empty-local` with the
 * imported tables, plus every matching pack preset as a lazy builtin whose
 * mappings/tables are layered over the imported mappings and empty tables.
 */
export function bootstrapPresetLibrary({
  portal,
  metadata,
  mappings = {},
  tables = {},
  packs = defaultPacks,
  options,
  ...unknown
} = {}) {
  assertKnownOptions('bootstrapPresetLibrary(options)', unknown, [
    'portal',
    'metadata',
    'mappings',
    'tables',
    'packs',
    'options',
  ]);
  const importedMappings = clone(mappings);
  const importedTables = clone(tables);
  const library = {
    'empty-local': {
      ...genericPresets()['empty-local'],
      tables: clone(importedTables),
    },
  };
  for (const pack of packs) {
    if (!packMatches(pack, portal)) continue;
    for (const [id, entry] of packPresetEntries(pack, { portal, metadata, options })) {
      if (Object.hasOwn(library, id))
        throw new Error(`Preset '${id}' from data pack ${pack.id} duplicates an existing preset`);
      defineLazyPreset(library, id, entry, {
        pack: pack.id,
        detached: true,
        finish: (body, { owned = false, stamp } = {}) => {
          // These sections are composed separately; cloning the whole body first
          // temporarily duplicates every generated business row for no purpose.
          const { mappings: bodyMappings, tables: bodyTables, ...rest } = body;
          const copy = owned ? (value) => value : clone;
          return seedPresetBody(
            {
              ...copy(rest),
              id,
              builtin: true,
              ...(bodyMappings ? { mappings: { ...clone(importedMappings), ...copy(bodyMappings) } } : {}),
              ...(bodyTables ? { tables: { ...clone(importedTables), ...copy(bodyTables) } } : {}),
            },
            metadata?.schema,
            { owned: true, stamp },
          );
        },
      });
    }
  }
  return library;
}

/**
 * Body-free preset listing for admin/CLI: generic presets, the portal library
 * (`library`, normally the bootstrap presets) and stored state presets.
 */
export function listPresets({ state = {}, library = {}, ...unknown } = {}) {
  assertKnownOptions('listPresets(options)', unknown, ['state', 'library']);
  const stored = state.presets ?? {};
  const ids = [...new Set([...Object.keys(genericPresets()), ...Object.keys(library ?? {}), ...Object.keys(stored)])];
  return ids.map((id) => {
    const saved = hasOwn(stored, id) ? stored[id] : undefined;
    const meta = presetDescriptor(library, id) ?? presetDescriptor(builtinPresets, id);
    const custom = saved !== undefined && (saved?.userConfigured === true || !meta || saved?.builtin !== true);
    const unavailable = !meta && isCompactDescriptor(saved);
    const configuredPreset = custom ? saved?.configurationPreset : meta?.configurationPreset;
    return {
      id,
      name: (custom ? saved?.name : meta?.name) ?? meta?.name ?? id,
      description: (custom ? saved?.description : meta?.description) ?? meta?.description ?? '',
      source: custom ? 'stored' : 'builtin',
      ...(meta?.pack ? { pack: meta.pack } : {}),
      ...(configuredPreset ? { configurationPreset: configuredPreset } : {}),
      ...(unavailable ? { unavailable: true } : {}),
    };
  });
}

/** The presets to choose instead of the unknown `name`. */
export const presetChoices = (name, sources) =>
  nameChoices(
    name,
    listPresets(sources).map(({ id }) => id),
    'presets',
  );

// UI metadata only. Never hydrate a lazy pack just to explain whether an entry or its optional
// linked configuration can be selected. Standalone hosts have no configuration experiments.
export function listRuntimePresets({ state, library, configurations }) {
  const links = configurations && new Set(configurations.map(({ id }) => id));
  return listPresets({ state, library }).map((entry) => {
    const custom = entry.source === 'stored';
    const info = {
      id: entry.id,
      name: typeof entry.name === 'string' ? entry.name : entry.id,
      description: typeof entry.description === 'string' ? entry.description : '',
      source: entry.source,
    };
    if (!custom && typeof entry.pack === 'string') info.pack = entry.pack;
    if (entry.unavailable) {
      info.unavailable = true;
      info.unavailableReason = 'The saved preset needs a data pack that is not loaded for this project.';
    }
    if (entry.configurationPreset) describeConfigurationLink(info, entry.configurationPreset, links);
    return info;
  });
}

function describeConfigurationLink(info, link, links) {
  // The Power Pages admin API also returns a detached copy of legacy non-string links.
  if (typeof link === 'string') info.configurationPreset = link;
  else if (links) info.configurationPreset = structuredClone(link);
  if (!links) info.configurationUnavailableReason = 'Linked configuration is available only on Power Pages.';
  else if (!links.has(link))
    info.configurationUnavailableReason =
      'The linked configuration is unavailable. You can still apply the data alone.';
}

export { presetDescriptor };
