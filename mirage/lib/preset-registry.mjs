import { assertKnownOptions } from './known-options.mjs';
import { requiredArgument } from './required-argument.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { activatePackRegistries, createPackRegistries, validateEndpoints } from './extensions.mjs';
import { snapshotPackExports, validatePackExports } from './pack-exports.mjs';
import { validateWebApiErrorTemplates } from './webapi-error-templates.mjs';
import { validateDataverseErrorTemplates } from './dataverse-error-templates.mjs';
import { collectDataverseMetadataDocument } from './dataverse-metadata-document.mjs';
import { seedPresetBody } from './solution-schema.mjs';
import { validatePersonaCatalog } from './persona-catalog.mjs';
import { configurationPresetReport, experimentId } from './experiment-presets.mjs';
import { validatePackDataFiles } from './pack-data-files.mjs';
import { flattenRows } from './flat-text.mjs';
import { recordSources, finishRecordSources } from './record-sources.mjs';

/**
 * Project-agnostic preset registry.
 *
 * The runtime never imports a project's data module directly. Data packs live
 * outside the toolkit and are named explicitly by a project
 * (`dataPacks: [{ id, module }]`). A pack default-exports
 * `{ id, name, description, matches({ portal }), presets({ portal, metadata,
 * options }), generators, personas, plugins }`; see mirage/docs/data-packs.md.
 */
// No installed or adjacent project code is imported implicitly.
export const PACKS_ROOT = null;
/** Marks a lazily generated preset getter; carries the body-free descriptor. */
export const LAZY_PRESET = Symbol.for('paqvilo-mirage.lazy-preset');
// An explicit factory transfers a new private graph on each application.
// Keep this separate from the public body-free descriptor.
export const OWNED_PRESET = Symbol('paqvilo-mirage.owned-preset');
// The body as the pack returns it, before the imported mappings and tables are layered in. `declaredOnly` runs no loader:
// a lazy entry then answers the `plugins` and `version` declared beside its loader, and `generator`, the name of the loader.
export const PRESET_BODY = Symbol('paqvilo-mirage.preset-body');
/** The body with the creation dates of the store that applies it; it shares rows with what the pack holds. */
export const STAMPED_PRESET = Symbol('paqvilo-mirage.stamped-preset');
// True on an entry whose body only its factory (`load` or `createOwned`) knows.
export const GENERATED_PRESET = Symbol('paqvilo-mirage.generated-preset');
const packIdPattern = /^[a-z0-9][a-z0-9._-]*$/;
const presetIdPattern = /^[\w.-]+$/;
const reserved = new Set(['__proto__', 'constructor', 'prototype']);
const packDirectories = new WeakMap();
// Export diagnostics (PACK_EXPORT_UNKNOWN, PACK_EXPORT_PENDING) recorded when a pack is validated.
const packExportDiagnostics = new WeakMap();
// One frozen snapshot per loaded pack module, so a module imported twice still dedupes by identity.
const packSnapshots = new WeakMap();
const snapshotPacks = new WeakSet();
export const packDirectory = (pack) => packDirectories.get(pack) ?? pack.parity?.directory;

/** Presets that are valid for every exported portal. */
export function genericPresets() {
  return {
    'empty-local': {
      id: 'empty-local',
      name: 'Empty local tables',
      description: 'Empty imported tables with exported permissions. No business data is copied.',
      tables: {},
    },
    'open-sandbox': {
      id: 'open-sandbox',
      name: 'Open sandbox',
      description:
        'Sets permissionMode to permissive so every local identity can read and write all local tables. Records are unchanged.',
      settings: { permissionMode: 'permissive' },
    },
    'strict-permissions': {
      id: 'strict-permissions',
      name: 'Strict table permissions',
      description:
        'Sets permissionMode to enforce so table permissions, web roles and scopes apply. Records are unchanged.',
      settings: { permissionMode: 'enforce' },
    },
    'contact-demo': {
      id: 'contact-demo',
      name: 'Contact and account demo',
      description:
        'One invented contact and organization with self/account permissions and a declarative full-name rule. Replaces the contact and account tables.',
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid' },
        account: { entitySet: 'accounts', idColumn: 'accountid' },
      },
      tables: {
        contact: [
          {
            contactid: '11111111-1111-1111-1111-111111111111',
            fullname: 'Local Portal User',
            parentcustomerid: '22222222-2222-2222-2222-222222222222',
          },
        ],
        account: [
          {
            accountid: '22222222-2222-2222-2222-222222222222',
            name: 'Local organisation',
          },
        ],
      },
      permissions: [
        {
          entity: 'contact',
          operations: ['read', 'update'],
          roles: ['Authenticated Users'],
          scope: 'self',
        },
        {
          entity: 'account',
          operations: ['read'],
          roles: ['Authenticated Users'],
          scope: 'account',
          field: 'accountid',
        },
      ],
      plugins: [
        {
          id: 'contact-name',
          entity: 'contact',
          operations: ['create', 'update'],
          set: {
            fullname: {
              op: 'concat',
              args: ['$record.firstname', ' ', '$record.lastname'],
            },
          },
          validate: [
            {
              field: 'lastname',
              required: true,
              message: 'Last name is required',
            },
          ],
        },
      ],
    },
  };
}

const dataProperty = (object, key) => {
  const property = Object.getOwnPropertyDescriptor(object, key);
  return property && 'value' in property ? property : null;
};

function validatePackGenerators(pack, fail) {
  const generators = dataProperty(pack, 'generators')?.value;
  if (generators === undefined) return;
  if (!generators || typeof generators !== 'object' || Array.isArray(generators))
    fail('generators must be an object of functions');
  for (const [name, generator] of Object.entries(generators))
    if (typeof generator !== 'function') fail(`generators.${name} must be a function`);
}

function validatePackDatasets(pack, fail) {
  const property = Object.getOwnPropertyDescriptor(pack, 'datasets');
  if (!property) return;
  const map = (value) => value && typeof value === 'object' && !Array.isArray(value);
  if (!map(property.value)) fail('datasets must be an object of named fragments or functions');
  for (const name of Object.keys(property.value)) {
    const slice = dataProperty(property.value, name)?.value;
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name) || !(map(slice) || typeof slice === 'function'))
      fail('datasets must map slice IDs to fragments or functions');
  }
}

function validatePackPersonas(pack, fail) {
  for (const key of ['personas', 'plugins']) {
    const property = dataProperty(pack, key);
    if (property?.value !== undefined && !Array.isArray(property.value)) fail(`${key} must be an array`);
  }
  const catalogProperty = Object.getOwnPropertyDescriptor(pack, 'personaCatalog');
  if (catalogProperty && !('value' in catalogProperty)) fail('personaCatalog must be a data property');
  if (catalogProperty?.value !== undefined) validatePersonaCatalog(catalogProperty.value, `Data pack ${pack.id}`);
}

function validatePackDataFileExport(pack, fail) {
  const dataFiles = Object.getOwnPropertyDescriptor(pack, 'dataFiles');
  if (dataFiles && !('value' in dataFiles)) fail('dataFiles must be an explicit data property');
  validatePackDataFiles(dataFiles?.value, `Data pack ${pack.id}.dataFiles`);
}

function validateNamedFunctionMap(pack, kind, fail) {
  const entries = dataProperty(pack, kind)?.value;
  if (
    entries !== undefined &&
    (!entries ||
      typeof entries !== 'object' ||
      Array.isArray(entries) ||
      Object.entries(entries).some(([name, handler]) => !name.trim() || typeof handler !== 'function'))
  )
    fail(`${kind} must map exported names to functions`);
}

function validatePackPluginSteps(pack, fail) {
  const pluginSteps = dataProperty(pack, 'pluginSteps')?.value;
  if (
    pluginSteps !== undefined &&
    (!pluginSteps ||
      typeof pluginSteps !== 'object' ||
      Array.isArray(pluginSteps) ||
      Object.entries(pluginSteps).some(
        ([id, handler]) =>
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id.replace(/[{}]/g, '')) ||
          typeof handler !== 'function' ||
          handler.constructor?.name === 'AsyncFunction',
      ))
  )
    fail('pluginSteps must map exported step IDs to synchronous functions');
}

function validatePackPluginRuntimes(pack, fail) {
  const entries = dataProperty(pack, 'pluginRuntimes')?.value;
  if (
    entries !== undefined &&
    (!entries ||
      typeof entries !== 'object' ||
      Array.isArray(entries) ||
      Object.entries(entries).some(
        ([id, value]) =>
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id.replace(/[{}]/g, '')) ||
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value),
      ))
  )
    fail('pluginRuntimes must map exact exported IDs to explicit trusted descriptors');
}

function validatePackExtensions(pack, fail) {
  const operators = dataProperty(pack, 'expressionOperators')?.value;
  if (
    operators !== undefined &&
    (!operators ||
      typeof operators !== 'object' ||
      Array.isArray(operators) ||
      Object.values(operators).some((value) => typeof value !== 'function'))
  )
    fail('expressionOperators must be an object of functions');
  for (const kind of ['serverLogics', 'cloudFlows']) validateNamedFunctionMap(pack, kind, fail);
  validatePackPluginSteps(pack, fail);
  validatePackPluginRuntimes(pack, fail);
}

function validatePackTemplates(pack, fail) {
  const templates = Object.getOwnPropertyDescriptor(pack, 'webApiErrorTemplates');
  if (templates && !('value' in templates)) fail('webApiErrorTemplates must be an explicit data property');
  const dataverseTemplates = Object.getOwnPropertyDescriptor(pack, 'dataverseErrorTemplates');
  if (dataverseTemplates && !('value' in dataverseTemplates))
    fail('dataverseErrorTemplates must be an explicit data property');
  try {
    validateEndpoints(pack.id, dataProperty(pack, 'endpoints')?.value);
    if (templates?.value !== undefined) validateWebApiErrorTemplates(templates.value);
    if (dataverseTemplates?.value !== undefined) validateDataverseErrorTemplates(dataverseTemplates.value);
    collectDataverseMetadataDocument([pack]);
  } catch (error) {
    fail(error.message);
  }
}

function hydrateConfigurationPreset(value, entry, id, pack) {
  experimentId(entry.configurationPreset);
  if (value.configurationPreset !== undefined && value.configurationPreset !== entry.configurationPreset) {
    const message = `Preset ${id} configurationPreset does not match its lazy descriptor`;
    const diagnostic = {
      code: 'PACK_CONFIGURATION_PRESET_LINK_INVALID',
      severity: 'error',
      pack: pack ?? null,
      preset: id,
      descriptorConfigurationPreset: entry.configurationPreset,
      bodyConfigurationPreset: typeof value.configurationPreset === 'string' ? value.configurationPreset : null,
      message,
    };
    throw Object.assign(new Error(message), {
      status: 400,
      code: diagnostic.code,
      details: { configurationPresetDiagnostic: diagnostic },
    });
  }
  return value.configurationPreset === undefined ? { ...value, configurationPreset: entry.configurationPreset } : value;
}

/** Validate a pack object without evaluating lazy personas/plugins getters. */
export function validatePack(pack, source = null) {
  // Only a call without arguments names the function; loadPack passes a module's missing default export as undefined.
  if (arguments.length === 0) requiredArgument('validatePack(pack, source)', 'a pack object');
  // source names the pack (its module or id) after "Data pack"; without one the message says "Data pack" once.
  const fail = (message) => {
    throw new Error(source ? `Data pack ${source}: ${message}` : `Data pack: ${message}`);
  };
  if (!pack || typeof pack !== 'object' || Array.isArray(pack)) fail('must default-export an object');
  if (typeof pack.id !== 'string' || !packIdPattern.test(pack.id)) fail('id must match /^[a-z0-9][a-z0-9._-]*$/');
  for (const key of ['name', 'description'])
    if (typeof pack[key] !== 'string' || !pack[key].trim()) fail(`${key} must be a nonempty string`);
  if (typeof pack.matches !== 'function') fail('matches({ portal }) must be a function');
  if (typeof pack.presets !== 'function' && !(pack.presets === undefined && dataProperty(pack, 'configurationPresets')))
    fail('presets({ portal, metadata, options }) must be a function');
  validatePackGenerators(pack, fail);
  validatePackDatasets(pack, fail);
  validatePackPersonas(pack, fail);
  configurationPresetReport([pack]);
  validatePackDataFileExport(pack, fail);
  // Extension points (lib/extensions.mjs): plugin expression operators and
  // HTTP endpoints under /__sim/ served while the pack matches the portal.
  validatePackExtensions(pack, fail);
  validatePackTemplates(pack, fail);
  // Recognized exports (lib/pack-exports.mjs): invalid values throw, unknown keys are diagnostics.
  // The validated pack is a frozen snapshot of its own data exports, so a getter or Proxy cannot answer differently later.
  const validated = snapshotPacks.has(pack) ? pack : (packSnapshots.get(pack) ?? snapshotPackExports(pack));
  packSnapshots.set(pack, validated);
  snapshotPacks.add(validated);
  packExportDiagnostics.set(validated, validatePackExports(validated));
  return validated;
}

/** Directories under `root` that contain a `pack.mjs`, sorted for determinism. */
export async function builtinPackModules(root = PACKS_ROOT) {
  if (root == null) return [];
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const modules = [];
  for (const entry of entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name))) {
    const file = path.join(root, entry.name, 'pack.mjs');
    try {
      if ((await fs.stat(file)).isFile()) modules.push(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return modules;
}

const moduleLabel = (module) =>
  module && typeof module === 'object' && !(module instanceof URL)
    ? `supplied pack ${module.id ?? '(no id)'}`
    : String(module);

/** Import and validate one pack module (absolute path or file URL). */
export async function loadPack(
  module = requiredArgument('loadPack(module)', 'a pack module (absolute path, file URL or module object)'),
) {
  if (module && typeof module === 'object' && !(module instanceof URL)) {
    return validatePack(module, module.id ?? 'loaded pack');
  }
  const url =
    module instanceof URL || /^file:/i.test(String(module))
      ? String(module)
      : pathToFileURL(path.resolve(String(module))).href;
  const file = fileURLToPath(url);
  let imported;
  try {
    imported = await import(url);
  } catch (error) {
    // The import error alone ("Unexpected token ';'") does not say which pack it belongs to; V8 gives no location for it.
    let reason = error?.message ?? String(error);
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && error.url === url) reason = 'the module file was not found';
    else if (error instanceof SyntaxError) reason = `syntax error: ${reason}`;
    throw new Error(`Data pack ${file}: could not be loaded: ${reason}`, { cause: error });
  }
  const pack = validatePack(imported.default, file);
  packDirectories.set(pack, path.dirname(file));
  return pack;
}

/** True when a pack declares that it serves the supplied imported portal. */
export function packMatches(pack, portal) {
  if (portal == null) return true;
  try {
    return pack.matches({ portal }) === true;
  } catch (error) {
    throw new Error(`Data pack ${pack.id} matches() failed: ${error.message}`, {
      cause: error,
    });
  }
}

const explicitEntries = (entries, base, label) => {
  if (entries == null) return [];
  if (!Array.isArray(entries)) throw new Error(`${label} must be an array`);
  return entries.map((entry, index) => {
    if (typeof entry === 'string') entry = { module: entry };
    if (!entry || typeof entry !== 'object' || typeof entry.module !== 'string' || !entry.module.trim())
      throw new Error(`${label}[${index}].module is required`);
    if (entry.id != null && (typeof entry.id !== 'string' || !packIdPattern.test(entry.id)))
      throw new Error(`${label}[${index}].id is invalid`);
    const module = /^file:/i.test(entry.module) ? fileURLToPath(entry.module) : path.resolve(base, entry.module);
    return { id: entry.id, module };
  });
};

/**
 * Discover data packs: every `packs/<id>/pack.mjs` plus explicit project
 * entries. With a portal, only packs whose `matches({ portal })` returns true
 * are returned; without one, every valid pack is returned. The array carries
 * `diagnostics` (export diagnostics of every loaded pack) and `registries`
 * (expression operators and shell conventions of the matched packs only,
 * activated for the extension lookups; lib/extensions.mjs).
 */
export async function packModules({ project, explicit = [], root = PACKS_ROOT } = {}) {
  const base = project?.configFile ? path.dirname(path.resolve(project.configFile)) : process.cwd();
  return [
    ...(await builtinPackModules(root)).map((module) => ({ module })),
    ...explicitEntries(project?.dataPacks, base, 'project.dataPacks'),
    ...explicitEntries(explicit, base, 'explicit'),
  ];
}

export async function discoverPacks({
  project,
  portal,
  explicit = [],
  root = PACKS_ROOT,
  packs: suppliedPacks = [],
  ...unknown
} = {}) {
  assertKnownOptions('discoverPacks(options)', unknown, ['project', 'portal', 'explicit', 'root', 'packs']);
  if (!Array.isArray(suppliedPacks)) throw new Error('packs must be an array');
  const entries = [...(await packModules({ project, explicit, root })), ...suppliedPacks.map((module) => ({ module }))];
  const loaded = new Map();
  const packs = [];
  for (const entry of entries) {
    const pack = await loadPack(entry.module);
    if (entry.id && entry.id !== pack.id)
      throw new Error(`Data pack ${entry.module} declares id '${pack.id}', expected '${entry.id}'`);
    const previous = loaded.get(pack.id);
    if (previous) {
      if (previous.pack === pack) continue;
      throw new Error(
        `Duplicate data pack id '${pack.id}' in ${moduleLabel(previous.module)} and ${moduleLabel(entry.module)}`,
      );
    }
    loaded.set(pack.id, { module: entry.module, pack });
    if (packMatches(pack, portal)) packs.push(pack);
  }
  // Non-enumerable, so the result still compares and serialises as the plain list of packs.
  return Object.defineProperties(packs, {
    diagnostics: { value: [...loaded.values()].flatMap(({ pack }) => packExportDiagnostics.get(pack) ?? []) },
    registries: { value: activatePackRegistries(createPackRegistries(packs)) },
  });
}

/** Export diagnostics recorded when the pack was validated (empty for a pack that was not). */
export function packDiagnostics(pack) {
  return packExportDiagnostics.get(pack) ?? [];
}

/** Body-free descriptor of one library entry, or null when it is absent. */
export function presetDescriptor(library, id) {
  if (!library || typeof library !== 'object' || !Object.hasOwn(library, id)) return null;
  const property = Object.getOwnPropertyDescriptor(library, id);
  const lazy = property.get?.[LAZY_PRESET];
  if (lazy) return { ...lazy };
  const value = property.value;
  return {
    id,
    name: value?.name ?? id,
    description: value?.description ?? '',
    ...(value?.configurationPreset ? { configurationPreset: value.configurationPreset } : {}),
    ...(value?.pack ? { pack: value.pack } : {}),
    lazy: false,
  };
}

// Every build answers a graph that nobody else holds. What a loader returned stays memoized instead.
const buildsPrivately = ({ owned, generated, detached }) => owned || (detached && !generated);

// A complete preset body is already held by its pack: its finished copy, as large as the data, is built again when needed.
// What a loader returned is kept, since a second call may answer something else.
function keptBody(build, { rebuilt }) {
  let kept = null;
  return () => {
    let body = kept?.deref();
    if (body === undefined) {
      body = build();
      const strong = body;
      kept = rebuilt ? new WeakRef(body) : { deref: () => strong };
    }
    return body;
  };
}

/** A second call of a pack's loader may answer something else, so what it returned is kept. */
function answeredOnce(load) {
  let answer = null;
  return () => {
    answer ??= { body: load() };
    return answer.body;
  };
}

/** What a lazy entry declares beside its loader. */
const declaredParts = (entry) =>
  Object.fromEntries(
    ['plugins', 'version'].filter((name) => entry[name] !== undefined).map((name) => [name, entry[name]]),
  );

/**
 * Define a memoized lazy preset. `entry` is either a complete preset body or
 * `{ name, description, load() }`, or an explicit `createOwned()` factory.
 * Legacy loads and public previews are memoized (the copy of a complete body only while it is in use); owned
 * applications create a new transferred graph. `finish(body, { owned: true })` may adopt only that graph. `detached` says
 * that `finish` always answers a private copy, which an application then takes as it is. A lazy entry may declare `plugins`
 * and `version` beside its loader: they are the preset's own, and a kept state is compared with them without loading the
 * body.
 */
export function defineLazyPreset(
  library = requiredArgument('defineLazyPreset(library, id, entry, options)', 'a preset library'),
  id,
  entry,
  { pack, finish, detached = false, ...unknown } = {},
) {
  assertKnownOptions('defineLazyPreset(library, id, entry, options)', unknown, ['pack', 'finish', 'detached']);
  if (!presetIdPattern.test(id) || reserved.has(id))
    throw new Error(`Invalid preset id '${id}'${pack ? ' in data pack ' + pack : ''}`);
  if (!entry || typeof entry !== 'object')
    throw new Error(`Preset ${id}${pack ? ' in data pack ' + pack : ''} must be an object`);
  const legacyLoad = typeof entry.load === 'function';
  const factory = legacyLoad ? undefined : Object.getOwnPropertyDescriptor(entry, 'createOwned')?.value;
  const owned = typeof factory === 'function';
  const generated = legacyLoad || owned;
  let load;
  if (legacyLoad) load = answeredOnce(entry.load);
  else if (owned) load = factory;
  else load = () => entry;
  const declared = generated ? declaredParts(entry) : {};
  const loadBody = (context) => {
    const value = owned ? load({ records: recordSources(), ...context }) : load();
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      (owned && ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    )
      throw new Error(`Preset ${id}${pack ? ' in data pack ' + pack : ''} did not load an object`);
    return Object.keys(declared).length ? { ...value, ...structuredClone(declared) } : value;
  };
  // `stamp`: the creation date of a row that has none, when a store applies the preset; else the time of the computer. A store
  // stores the streams itself, with their dates (record-date-seeds.mjs), so that each row is read and written once.
  const build = (context, stamp) => {
    let value = loadBody(context);
    // Before any copy: the body of a generated preset is the largest graph of a start and of a reset.
    flattenRows(value.tables);
    // A lazy descriptor's configuration link is also part of its hydrated preset.
    // Reject contradictory metadata rather than listing one scenario and applying another.
    if (entry.configurationPreset !== undefined) {
      value = hydrateConfigurationPreset(value, entry, id, pack);
    }
    if (value.personaCatalog !== undefined) validatePersonaCatalog(value.personaCatalog, `Preset ${id}`);
    if (value.configurationPreset !== undefined) experimentId(value.configurationPreset);
    let finished = value;
    if (finish) {
      const options = { ...(owned ? { owned } : {}), ...(stamp ? { stamp } : {}) };
      finished = finish(value, options);
    }
    return context && stamp ? finished : finishRecordSources(finished);
  };
  const get = keptBody(() => build(), { rebuilt: !generated });
  if (buildsPrivately({ owned, generated, detached })) get[OWNED_PRESET] = build;
  else get[STAMPED_PRESET] = (stamp) => build(undefined, stamp);
  get[GENERATED_PRESET] = generated;
  get[PRESET_BODY] = ({ declaredOnly = false } = {}) => {
    if (!declaredOnly) return loadBody();
    return generated ? { ...declared, generator: owned ? 'createOwned' : 'load' } : loadBody();
  };
  get[LAZY_PRESET] = Object.freeze({
    id,
    name: entry.name ?? id,
    description: entry.description ?? '',
    ...(entry.configurationPreset ? { configurationPreset: entry.configurationPreset } : {}),
    ...(pack ? { pack } : {}),
    lazy: true,
  });
  Object.defineProperty(library, id, {
    enumerable: true,
    configurable: true,
    get,
    set(value) {
      Object.defineProperty(library, id, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    },
  });
  return library;
}

/** Call a pack's preset factory and check ids before they enter a library. */
export function packPresetEntries(pack, { portal, metadata, options } = {}) {
  const entries = pack.presets?.({ portal, metadata, options: options ?? {} }) ?? {};
  if (typeof entries !== 'object' || Array.isArray(entries))
    throw new Error(`Data pack ${pack.id} presets() must return an object`);
  return Object.entries(entries);
}

/**
 * Merged `{ id: preset }` library: generic presets plus every supplied pack
 * that matches the portal (all supplied packs without a portal). Pack bodies
 * remain lazy getters until first read; `presetDescriptor` lists them without
 * generating records.
 */
export function presetLibrary({ portal, metadata, packs = [], options, ...unknown } = {}) {
  assertKnownOptions('presetLibrary(options)', unknown, ['portal', 'metadata', 'packs', 'options']);
  const library = genericPresets();
  for (const pack of packs) {
    if (!packMatches(pack, portal)) continue;
    for (const [id, entry] of packPresetEntries(pack, { portal, metadata, options })) {
      if (Object.hasOwn(library, id))
        throw new Error(`Preset '${id}' from data pack ${pack.id} duplicates an existing preset`);
      defineLazyPreset(library, id, entry, {
        pack: pack.id,
        finish: (body, options) => seedPresetBody(body, metadata?.schema, options),
      });
    }
  }
  return library;
}

/** Value-free preflight for configuration bodies and links declared in preset descriptors.
 * Lazy preset loaders are not evaluated; put configurationPreset on their descriptor. */
export function configurationPresetDiagnostics(
  packOrPacks = requiredArgument('configurationPresetDiagnostics(packOrPacks)', 'a pack or an array of packs'),
  options = {},
) {
  assertKnownOptions('configurationPresetDiagnostics(packOrPacks, options)', options, [
    'portal',
    'metadata',
    'options',
  ]);
  const packs = Array.isArray(packOrPacks) ? packOrPacks : [packOrPacks];
  const report = configurationPresetReport(packs);
  const diagnostics = [...report.diagnostics],
    ids = new Set(['source-defaults', 'expanded-query-budget', 'webapi-disabled', ...report.presets.map((p) => p.id)]);
  for (const pack of packs) {
    let entries;
    try {
      entries = packPresetEntries(pack, options);
    } catch {
      diagnostics.push({
        code: 'PACK_CONFIGURATION_PRESET_LINK_INVALID',
        severity: 'error',
        pack: pack.id,
        message: `Data pack ${pack.id} preset descriptors could not be inspected.`,
      });
      continue;
    }
    for (const [id, entry] of entries) {
      if (entry?.configurationPreset === undefined) continue;
      try {
        experimentId(entry.configurationPreset);
      } catch {
        diagnostics.push({
          code: 'PACK_CONFIGURATION_PRESET_LINK_INVALID',
          severity: 'error',
          pack: pack.id,
          preset: id,
          message: `Data preset ${id} must name a valid configuration preset ID.`,
        });
        continue;
      }
      if (!ids.has(entry.configurationPreset))
        diagnostics.push({
          code: 'PACK_CONFIGURATION_PRESET_LINK_UNKNOWN',
          severity: 'error',
          pack: pack.id,
          preset: id,
          configurationPreset: entry.configurationPreset,
          message: `Data preset ${id} names unavailable configuration preset ${entry.configurationPreset}.`,
        });
    }
  }
  return diagnostics;
}
