import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { DataError } from './data-error.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { stampSeededVersions } from './dataverse-changes.mjs';
import { isElastic } from './dataverse-elastic.mjs';
import { completeElasticMappings } from './dataverse-standard.mjs';
import { guidKey } from './dataverse-values.mjs';
import { uuidV5 } from './uuid-v5.mjs';
import { packDirectory, validatePackDataFiles } from './pack-data-files.mjs';
import { simulationSettings, simulationReport } from './simulation-settings.mjs';
import { stateDigest } from './state-stream.mjs';
import { conflict, readStateFile, StateStorage } from './state-storage.mjs';
import { compactState } from './json-text.mjs';
import { INTERNAL_TABLES } from './organization-tables.mjs';
import { packJournalOf, publishTransactionalFiles, recoverTransactionalFiles } from './transactional-files.mjs';
import { cloneStateData } from './state-clone.mjs';
import { keepFolder, keepOriginal } from './start-writes.mjs';
import {
  INVITE_REDEMPTION,
  SITE_MEMBERSHIPS,
  WEBAPI_UNSUPPORTED_TABLES,
  POWER_PAGES_TABLES,
} from './platform-tables.mjs';
import { savedText } from '../../lense/local-file.mjs';

// Platform infrastructure belongs to the private runtime, independently of the
// business dataset. These are platform contracts, never project table prefixes.
const runtimeTables = new Set([
  'organization',
  'businessunit',
  'systemuser',
  'role',
  'privilege',
  'team',
  'systemuserroles',
  'teamroles',
  'teammembership',
  'roleprivileges',
  'principalobjectaccess',
  'principalobjectattributeaccess',
  'systemuserbusinessunitentitymap',
  'fieldsecurityprofile',
  'fieldpermission',
  'systemuserprofiles',
  'teamprofiles',
  'transactioncurrency',
  'usersettings',
  // The working hours of the organization and its users come with the installation.
  'calendar',
  'calendarrule',
  'audit',
  'plugintracelog',
  'asyncoperation',
  'backgroundoperation',
  'bulkdeleteoperation',
  'bulkdeletefailure',
  // Process run history (a classic workflow run's log and a real-time failure's session), as asyncoperation.
  'workflowlog',
  'processsession',
  // Process definitions and their activation rows: Solution-seeded control plane (activation, deactivation), never pack DATA.
  'workflow',
  // Plug-in registrations, service endpoints, Dataverse Functions and masking rules: Solution-seeded control plane at every
  // level, never pack DATA (a preset that carries them replaces the runtime rows; organization-presets keeps the seeded ones).
  'sdkmessageprocessingstep',
  'sdkmessageprocessingstepimage',
  // The message catalogue: seeded from the platform, the registry and customapi rows at every start, and rewritten when a
  // custom API is created, renamed, rebound or deleted. Derived from its sources, never pack DATA.
  'sdkmessage',
  'sdkmessagefilter',
  'plugintype',
  'pluginassembly',
  // A plug-in package and a step's secure configuration: the secure text and up to 16 MB of package content are control-plane
  // state, never pack DATA.
  'pluginpackage',
  'sdkmessageprocessingstepsecureconfig',
  'serviceendpoint',
  'fxexpression',
  'maskingrule',
  'attributemaskingrule',
  // Deployment-profile state: a profile switch rewrites environment variable values and connection references.
  'environmentvariabledefinition',
  'environmentvariablevalue',
  'connectionreference',
  'importjob',
  'import',
  'importfile',
  'importlog',
  'importmap',
  'solution',
  'solutioncomponent',
  'solutioncomponentdefinition',
  'publisher',
  'dependency',
  'dependencynode',
  'solutionhistory',
  'solutionhistorydata',
  'solutioncomponentconfiguration',
  ...INTERNAL_TABLES,
  // Power Pages configuration (Learn's configuration tables, both data models): the export seeds it and a deployment
  // profile switch rewrites it (enhanced authorization, site settings); site state, never business DATA.
  ...WEBAPI_UNSUPPORTED_TABLES,
  ...POWER_PAGES_TABLES.values(),
]);
// More tables whose rows the runtime writes itself: the time zones of the organization, the activity a redeemed invitation
// leaves and the web role memberships of both data models. Like the tables above they need no pack DATA owner; a pack that
// declares one, or whose new tables hold them, keeps it.
const ownedUnlessDeclared = new Set([
  'timezonedefinition',
  'timezonelocalizedname',
  INVITE_REDEMPTION,
  ...SITE_MEMBERSHIPS,
]);
/** Whether the runtime writes the rows of a table itself: they are platform data, never the data of a project. */
export const runtimeRows = (table) => runtimeTables.has(table) || ownedUnlessDeclared.has(table);
const metadataKeys = Object.freeze([
  'globalOptionSets',
  'deletedChoices',
  'customColumns',
  'tableFacts',
  'editedOptions',
  'metadataLog',
  'solutionComponents',
  'managedLayers',
  'componentOrigin',
  'solutionPayloads',
  'solutionComponentSettings',
]);
// These platform rows define public operation signatures rather than business
// records. Keep their policy and durable source with normalized schema.
const schemaTables = Object.freeze(['customapi', 'customapirequestparameter', 'customapiresponseproperty']);
const fail = (message, code = 'InvalidPackData', status = 400) =>
  Object.assign(new DataError(message, status, code), { persistenceFailure: true });
// Schema is compared by what it declares: the order of its members is no part of it (an import may bring another one).
const schemaDigest = (value) => stateDigest(value, { sortKeys: true });
// A row's version is no edit of it: a reset counts the versions from the start again, and can give the same row another one.
const project = (item) => {
  if (!plain(item) || !Object.hasOwn(item, 'versionnumber')) return item;
  const columns = { ...item };
  delete columns.versionnumber;
  return columns;
};
const bytesHash = (value) => createHash('sha256').update(value).digest('hex');
const plain = (value) => value && typeof value === 'object' && !Array.isArray(value);
const UNSAFE_TABLE_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const SIMPLE_TABLE_NAME = /^[a-z][a-z0-9_]*$/i;
// Every table key of a pack schema object is checked before any entry is copied into runtime state.
const tableEntries = (object, label) => {
  for (const name of Object.keys(object))
    if (UNSAFE_TABLE_NAMES.has(name) || !SIMPLE_TABLE_NAME.test(name))
      throw fail(`Pack ${label} use an unsafe table name: ${name}`);
  return Object.entries(object);
};
const at = (root, keys) =>
  keys.reduce((value, key) => (value && Object.hasOwn(value, key) ? value[key] : undefined), root);
function put(root, keys, value) {
  if (!keys.length) return value;
  const parent = at(root, keys.slice(0, -1));
  if (!plain(parent)) throw fail('The declared JSON data location no longer exists.');
  Object.defineProperty(parent, keys.at(-1), { value, enumerable: true, writable: true, configurable: true });
  return root;
}
const schemaOf = (state) => ({
  mappings: state.mappings ?? {},
  ...Object.fromEntries(metadataKeys.map((key) => [key, state.dataverse?.[key] ?? null])),
  schemaRecords: Object.fromEntries(schemaTables.map((table) => [table, state.tables?.[table] ?? []])),
});
// The schema's table mappings and the rest of it hashed apart: a preset's mappings are declared schema, every other
// schema difference keeps the level's rule.
const schemaHashes = (state, platformMappings) => {
  const { mappings, schemaRecords, ...rest } = schemaOf(state);
  // A mapping the runtime declared is left out as long as it is the declared one: adding it is no schema change.
  const declared = [...platformMappings]
    .filter(([table, digest]) => Object.hasOwn(mappings, table) && schemaDigest(mappings[table]) === digest)
    .map(([table]) => table);
  const compared = declared.length
    ? Object.fromEntries(Object.entries(mappings).filter(([table]) => !declared.includes(table)))
    : mappings;
  return {
    mappings: schemaDigest(compared),
    rest: schemaDigest(rest) + stateDigest(schemaRecords, { sortKeys: true, project }),
  };
};
// A definition whose members are in another order is unchanged for both schema policy and DATA ownership.
const recordHash = (table, value) => stateDigest(value, { sortKeys: schemaTables.includes(table), project });
const rowHashes = (state) =>
  new Map(Object.entries(state.tables ?? {}).map(([table, rows]) => [table, recordHash(table, rows)]));
// The table hashes after a transaction that names its written tables (DataStore passes the row
// transaction's touched tables): unchanged tables keep their baseline hash instead of being rehashed.
const dirtyRowHashes = (state, baseline, dirty) => {
  const tables = state.tables ?? {},
    rows = new Map(baseline);
  for (const table of baseline.keys()) if (!Object.hasOwn(tables, table)) rows.delete(table);
  for (const table of Object.keys(tables))
    if (!baseline.has(table) || dirty.has(table)) rows.set(table, recordHash(table, tables[table]));
  return rows;
};
const rowIdentity = (row, mapping, idColumn = mapping?.idColumn) =>
  JSON.stringify([
    guidKey(row[idColumn]) ?? String(row[idColumn]).toLowerCase(),
    ...(isElastic(mapping) ? [row.partitionid ?? null] : []),
  ]);
const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative);
};

function loadSchemaEntry(state, entry, metadataKeys, schemaTables, authoritativeSchemaRecords) {
  const schema = at(entry.document, entry.schemaPath);
  if (!plain(schema)) throw fail(`The schema location in ${entry.file} must already exist as an object.`);
  if (schema.mappings !== undefined) {
    if (!plain(schema.mappings)) throw fail('Pack schema mappings must be an object.');
    state.mappings ??= {};
    for (const [table, mapping] of tableEntries(schema.mappings, 'mappings'))
      state.mappings[table] = structuredClone(mapping);
  }
  for (const key of metadataKeys)
    if (schema[key] != null) {
      state.dataverse ??= {};
      state.dataverse[key] = structuredClone(schema[key]);
    }
  loadSchemaRecords(state, schema.schemaRecords, schemaTables, authoritativeSchemaRecords);
}

function loadSchemaRecords(state, schemaRecords, schemaTables, authoritativeSchemaRecords) {
  if (schemaRecords === undefined) return;
  if (!plain(schemaRecords)) throw fail('Pack schemaRecords must be an object.');
  tableEntries(schemaRecords, 'schemaRecords');
  for (const table of schemaTables)
    if (schemaRecords[table] !== undefined) {
      if (!Array.isArray(schemaRecords[table]) || schemaRecords[table].some((row) => !plain(row)))
        throw fail(`Pack schemaRecords.${table} must be a record array.`);
      state.tables ??= {};
      state.tables[table] = structuredClone(schemaRecords[table]);
      authoritativeSchemaRecords.add(table);
    }
}

// A preset can repeat the same custom API signature beside different business data. Keep exactly
// those definitions, including the absence of a version, which a seeded row has until its first write. The normal schema
// policy still checks every new, edited or removed definition.
function retainPresetSchema(state, tables) {
  const retained = new Map();
  for (const table of schemaTables) {
    const rows = tables?.[table];
    const prior = state.tables?.[table];
    if (!rows?.length || !prior?.length) continue;
    const id = state.mappings?.[table]?.idColumn ?? `${table}id`;
    const previous = new Map(prior.map((row) => [row[id], row]));
    const kept = new Set();
    for (const [index, row] of rows.entries()) {
      const before = previous.get(row[id]);
      if (!before) continue;
      const versionnumber = before.versionnumber;
      if (
        !isDeepStrictEqual({ ...row, versionnumber: row.versionnumber ?? versionnumber }, { ...before, versionnumber })
      )
        continue;
      rows[index] = cloneStateData(before);
      kept.add(index);
    }
    retained.set(table, kept);
  }
  return retained;
}

function restoreVersion(row, before, systemId) {
  if (before?.versionnumber == null) return;
  // Compare the values a restart will expose. Only SYSTEM defaults can be filled back in by stampSeededOwnership.
  const current = { ...row, versionnumber: before.versionnumber };
  const automatic = (name) =>
    systemId && row[name] == null && before[name]?.logical_name === 'systemuser' && before[name].id === systemId;
  for (const name of ['createdby', 'modifiedby']) if (automatic(name)) current[name] = before[name];
  if (automatic('ownerid'))
    for (const name of ['ownerid', 'owninguser', 'owningteam', 'owningbusinessunit'])
      if (Object.hasOwn(before, name)) current[name] = before[name];
  if (isDeepStrictEqual(current, before)) row.versionnumber = before.versionnumber;
}

// A DATA file without versions is authoritative, but reading the same row again is not a write. Reuse its
// checkpoint version when the file agrees, disregarding the owner and creator columns the runtime itself adds.
function loadRows(state, table, rows, owner) {
  const prior = state.tables[table];
  const loaded = structuredClone(rows);
  if (prior?.length && loaded.some((row) => row.versionnumber == null)) {
    const organization = guidKey(state.dataverse?.organizationId);
    const systemId = organization && uuidV5(organization, 'systemuser:SYSTEM');
    const identity = (row) => rowIdentity(row, state.mappings?.[table], owner.idColumn);
    const previous = new Map(prior.map((row) => [identity(row), row]));
    for (const row of loaded) {
      if (row.versionnumber != null) continue;
      const before = previous.get(identity(row));
      restoreVersion(row, before, systemId);
    }
  }
  state.tables[table] = loaded;
}

function loadEntryTables(state, entry, owners, runtimeTables, validateRows) {
  // DATA loads before organization startup. Validation, version restoration and later writes must all
  // use the same partition-aware mapping, including when a schema file supplies just the column names.
  const load = (table, rows, owner) => {
    state.mappings ??= {};
    completeElasticMappings(state.mappings, [table]);
    validateRows(table, rows, owner, state);
    loadRows(state, table, rows, owner);
  };
  if (entry.newTablesPath) {
    const tables = at(entry.document, entry.newTablesPath);
    if (!plain(tables)) throw fail(`The new tables location in ${entry.file} must already exist as an object.`);
    for (const [table, rows] of Object.entries(tables)) {
      if (
        !/^[a-z][a-z0-9_]*$/i.test(table) ||
        ['constructor', 'prototype', '__proto__'].includes(table) ||
        owners.has(table) ||
        runtimeTables.has(table)
      )
        throw fail(`Invalid or conflicting new table owner ${table}.`);
      const owner = { entry, path: [...entry.newTablesPath, table], idColumn: state.mappings?.[table]?.idColumn };
      load(table, rows, owner);
      owners.set(table, owner);
    }
  }
  for (const [table, owner] of Object.entries(entry.tables)) {
    const rows = at(entry.document, owner.path);
    load(table, rows, owner);
  }
}

function assertWritableTable(table, ownerFor, schemaOwner, schemaTables, starting) {
  if (!starting && !ownerFor(table) && !runtimeRows(table) && !(schemaOwner && schemaTables.includes(table)))
    throw fail(
      `Table ${table} has no declared writable pack DATA file. Declare its owner or use dry run.`,
      'SimulationDataTargetRequired',
      409,
    );
}

function updateChangedTable(table, state, ownerFor, newTablesOwner, documentOf, documents, validateRows) {
  const owner = ownerFor(table);
  if (!owner) return;
  if (
    !state.mappings?.[table] &&
    newTablesOwner === owner.entry &&
    owner.path.length === newTablesOwner.newTablesPath.length + 1
  ) {
    delete at(documentOf(owner.entry), newTablesOwner.newTablesPath)[table];
    return;
  }
  const value = state.tables?.[table] ?? [];
  validateRows(table, value, owner, state);
  const rows = cloneStateData(value);
  documents.set(owner.entry, owner.path.length ? put(documentOf(owner.entry), owner.path, rows) : rows);
}

function assertInsidePack(root, file, message) {
  if (!inside(root, file)) throw fail(message);
}

function registerPackOwners(owners, entry) {
  for (const [table, owner] of Object.entries(entry.tables)) {
    if (owners.has(table)) throw fail(`Table ${table} has more than one pack data owner.`);
    owners.set(table, { ...owner, entry });
  }
}

function registerUniqueOwner(current, entry, message) {
  if (current) throw fail(message);
  return entry;
}

function updatePublishedFiles(published, runtimeFile, runtimeDigest, descriptors, documents) {
  for (const result of published) {
    if (result.file === runtimeFile) runtimeDigest = result.digest;
    else {
      const entry = descriptors.find((item) => item.file === result.file);
      entry.digest = result.digest;
      entry.document = documents.get(entry);
    }
  }
  return runtimeDigest;
}

function markAuthoritativeSchema(schemaChanged, schemaTables, authoritativeSchemaRecords) {
  if (schemaChanged) for (const table of schemaTables) authoritativeSchemaRecords.add(table);
}

function registerChangedOwners(changed, ownerFor, owners, mappings) {
  for (const table of changed) {
    const owner = ownerFor(table);
    if (owner && !owners.has(table)) owners.set(table, { ...owner, idColumn: mappings[table].idColumn });
  }
}

function assertSchemaWritable(schemaChanged, level, schemaOwner) {
  if (schemaChanged && level !== 'deep')
    throw fail(
      'Schema changes require deep simulation. Record edits are allowed in the current level.',
      'SimulationSchemaDisabled',
      403,
    );
  if (schemaChanged && !schemaOwner)
    throw fail(
      'Deep simulation requires an explicitly declared schemaPath in an existing pack DATA file.',
      'SimulationSchemaTargetRequired',
      409,
    );
}

function rowsForSave(tables, active, sourcePublication, state, baselineRows) {
  return tables instanceof Set && active && !sourcePublication
    ? dirtyRowHashes(state, baselineRows, tables)
    : rowHashes(state);
}

const EMPTY_TABLE = stateDigest([]);
// Without a schema change, a table that has no rows yet and one that does not exist are the same.
function changedRows(active, sourcePublication, baselineRows, rows, schemaDiffers) {
  const absent = schemaDiffers ? undefined : EMPTY_TABLE;
  return active && !sourcePublication
    ? [...new Set([...baselineRows.keys(), ...rows.keys()])].filter(
        (table) => (rows.get(table) ?? absent) !== (baselineRows.get(table) ?? absent),
      )
    : [];
}

// Read the state and its compare-and-swap digest together. A later edit must never supply the digest for older data.
async function loadCheckpoint(file, io) {
  const storage = new StateStorage(file);
  let state;
  try {
    state = await storage.loadDetached();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { state: undefined, digest: null };
  }
  if (!storage.recoveredTail) return { state, digest: storage.digest };
  // A recovered journal's digest covers only committed bytes. Pack publication compares the whole file.
  const digest = bytesHash(await io.readFile(file));
  await storage.assertUnchanged();
  return { state, digest };
}

/** Explicit storage adapter used by DataStore before any surface is composed.
 * Its schema policy becomes active once source and platform bootstrap finishes.
 * Direct pack writes and the ignored runtime checkpoint share one transaction. */
/* NOSONAR */ export async function createSimulationPersistence({
  settings,
  packs = [],
  stateFile,
  io = fs,
  // Receives a WRITER_LOCK_RECLAIMED diagnostic for each lock of an ended writer that is reclaimed.
  diagnostic,
  // For a persona copy: what `forCopy` of its owner's adapter returned. The copy keeps the rules of the level and its
  // owner's tables, and neither reads nor writes a pack DATA file.
  copyOf = null,
} = {}) {
  settings = simulationSettings(settings);
  if (!settings) return null;
  const memory = settings.level === 'dry-run';
  if (!memory && !stateFile)
    throw fail('Simulation and deep simulation require a private stateFile for transaction recovery.');
  const descriptors = [],
    owners = new Map();
  let newTablesOwner, schemaOwner;
  if (copyOf) {
    for (const [table, owner] of copyOf.owners) owners.set(table, owner);
    ({ newTablesOwner, schemaOwner } = copyOf);
  }
  for (const pack of copyOf ? [] : packs) {
    const declared = validatePackDataFiles(pack.dataFiles, `Data pack ${pack.id}.dataFiles`);
    if (!declared.length) continue;
    const directory = packDirectory(pack);
    if (!directory) throw fail(`Data pack ${pack.id} has no explicit module directory for its data files.`);
    const root = await io.realpath(directory);
    for (const definition of declared) {
      const candidate = path.resolve(root, definition.file);
      assertInsidePack(root, candidate, `Data pack ${pack.id} declares a file outside its directory.`);
      const file = await io.realpath(candidate);
      assertInsidePack(root, file, `Data pack ${pack.id} must own a regular JSON data file inside its directory.`);
      if (!(await io.stat(file)).isFile())
        throw fail(`Data pack ${pack.id} must own a regular JSON data file inside its directory.`);
      if (descriptors.some((entry) => entry.file === file))
        throw fail('Each pack data file must have exactly one descriptor.');
      const entry = { ...definition, packId: pack.id, root, candidate, file };
      descriptors.push(entry);
      registerPackOwners(owners, entry);
      if (entry.newTablesPath)
        newTablesOwner = registerUniqueOwner(newTablesOwner, entry, 'Only one pack data file may own new tables.');
      if (entry.schemaPath)
        schemaOwner = registerUniqueOwner(schemaOwner, entry, 'Only one pack data file may own normalized schema.');
    }
  }
  const runtimeFile = stateFile ? path.resolve(stateFile) : null;
  if (runtimeFile && descriptors.some((entry) => entry.file === runtimeFile))
    throw fail('Pack data and private runtime state must be different files.');
  const journalFile = runtimeFile && packJournalOf(runtimeFile);
  const allFiles = [...descriptors.map((entry) => entry.file), ...(runtimeFile ? [runtimeFile] : [])];
  let active = false,
    blocked = null,
    // The publication that runs or ran last: until it settles, a DATA file can be newer than its recorded digest.
    publishing = null,
    schemaHash,
    baselineRows = new Map(),
    initialRows = new Map(),
    runtimeDigest = null,
    reportCache;
  const sourcePublications = new AsyncLocalStorage();
  // A data preset applied as a whole (at startup or through /_sim/): its table mappings are declared schema, like a
  // source's, so they are accepted at every level; any other schema it changes (custom API definitions, metadata) keeps
  // the level's rule, and its rows are still written to the DATA owners of the tables they change. The store is
  // { active } and turned off when the application ends, so work it scheduled saves under the normal check.
  const presetApplications = new AsyncLocalStorage();
  // What a start changes in the rows it has loaded. A DATA file gets it for its tables; other tables need no file for it, as
  // they need none for what their source stored. The store is { active }, as above.
  const starts = new AsyncLocalStorage();
  const initialRecords = new Map();
  const authoritativeSchemaRecords = new Set(copyOf?.authoritativeSchemaRecords);
  /** Whether `file` still has the content this runtime last read or wrote. */
  const holds = async (file, digest) =>
    io.readFile(file).then(
      (bytes) => bytesHash(bytes) === digest(),
      () => false,
    );
  // Table -> hash of the mapping that the runtime declares for it.
  const platformMappings = new Map();
  const verifyFiles = async () => {
    for (const entry of descriptors) {
      if ((await io.realpath(entry.candidate)) !== entry.file || !inside(entry.root, await io.realpath(entry.file)))
        throw fail(`Pack data path changed: ${entry.candidate}.`, 'PackDataConflict', 409);
      if (bytesHash(await io.readFile(entry.file)) !== entry.digest)
        throw fail(
          `Pack DATA changed outside this runtime: ${entry.file}. Restart from the updated data.`,
          'PackDataConflict',
          409,
        );
    }
  };
  const capture = (state, rows = rowHashes(state), schema = schemaHashes(state, platformMappings)) => {
    schemaHash = schema;
    baselineRows = rows;
    reportCache = null;
  };
  const ownerFor = (table) =>
    owners.get(table) ??
    (newTablesOwner && !runtimeRows(table) && !schemaTables.includes(table) && !initialRows.has(table)
      ? { entry: newTablesOwner, path: [...newTablesOwner.newTablesPath, table], idColumn: null }
      : null);
  const validateRows = (table, rows, owner, state) => {
    if (!Array.isArray(rows)) throw fail(`Pack data for ${table} must be an array.`);
    const idColumn = owner.idColumn ?? state.mappings?.[table]?.idColumn;
    if (!idColumn || (owner.idColumn && state.mappings?.[table] && state.mappings[table].idColumn !== owner.idColumn))
      throw fail(`Pack data for ${table} disagrees with its primary key metadata.`);
    const ids = new Set();
    for (const row of rows) {
      const id = row?.[idColumn];
      if (!plain(row) || typeof id !== 'string' || !id.trim())
        throw fail(`Pack data for ${table} has a missing primary key.`);
      const identity = rowIdentity(row, state.mappings?.[table], idColumn);
      if (ids.has(identity)) throw fail(`Pack data for ${table} has a duplicate record identity.`);
      ids.add(identity);
    }
  };
  /** The DATA documents (entry -> new content) that a save with these changes writes. */
  const changedDocuments = (changed, state, schemaChanged) => {
    const documents = new Map();
    const documentOf = (entry) => {
      if (!documents.has(entry)) documents.set(entry, structuredClone(entry.document));
      return documents.get(entry);
    };
    for (const table of changed)
      updateChangedTable(table, state, ownerFor, newTablesOwner, documentOf, documents, validateRows);
    if (schemaChanged) {
      const document = documentOf(schemaOwner),
        original = at(document, schemaOwner.schemaPath);
      documents.set(
        schemaOwner,
        put(document, schemaOwner.schemaPath, { ...original, ...cloneStateData(schemaOf(state)) }),
      );
    }
    return documents;
  };
  /** A persona copy writes no DATA document: its rows pass the same checks and go to its own state file. */
  const checkedCopyRows = (changed, state) => {
    for (const table of changed) {
      const owner = state.mappings?.[table] && ownerFor(table);
      if (owner) validateRows(table, state.tables?.[table] ?? [], owner, state);
    }
    return new Map();
  };
  return {
    schemaRecordsAuthoritative: (table) => authoritativeSchemaRecords.has(table),
    /** The declared pack DATA files, which only this runtime may change while it runs. */
    dataFiles: descriptors.map((entry) => entry.file),
    /** Whether `file` is a declared pack DATA file with the content that this runtime read or wrote last. */
    async holdsOwnData(file) {
      const real = await io.realpath(file).catch(() => null);
      const entry = descriptors.find((item) => item.file === real);
      if (!entry) return false;
      for (;;) {
        const settled = publishing;
        await settled?.catch(() => {});
        const content = await io.readFile(entry.file).catch(() => null);
        // Another save that began meanwhile can have written what was just read.
        if (publishing === settled) return content !== null && bytesHash(content) === entry.digest;
      }
    },
    /**
     * Whether a declared pack DATA file owns this table: its rows are authoritative at startup, at every level. A persona
     * copy has no such file: the preset of its context replaces the rows.
     */
    dataOwned: (table) => !copyOf && owners.has(table),
    /** Refuses a state file that is not the one this runtime last read or wrote. */
    async assertUnchanged() {
      if (blocked) throw fail(blocked, 'PersistenceRecoveryRequired', 500);
      if (!(await holds(runtimeFile, () => runtimeDigest))) throw conflict();
    },
    /**
     * What the adapter of a persona copy starts from (`copyOf`), with a copy of `state`, the state of this runtime. The
     * checkpoint can be older than that: DATA files edited between two runs are in it only after the next save.
     */
    forCopy(state) {
      const copy = cloneStateData(state);
      compactState(copy, state);
      return {
        state: copy,
        owners: new Map(owners),
        newTablesOwner,
        schemaOwner,
        authoritativeSchemaRecords: new Set(authoritativeSchemaRecords),
      };
    },
    retainPresetSchema,
    /** Names a mapping that the runtime itself declares (DataStore.ensurePlatformTable, declarePlatformTables). */
    platformMapping: (table, mapping) => platformMappings.set(table, schemaDigest(mapping)),
    /** Runs fn (a preset application) with the preset's table mappings accepted as declared schema. */
    presetApplication: (fn) => {
      const application = { active: true };
      return presetApplications.run(application, async () => {
        try {
          return await fn();
        } finally {
          application.active = false;
        }
      });
    },
    /** Whether a pack DATA file persists this table (simulation/deep): dataverse-storage-routing keeps its small bodies inline. */
    packOwned: (table) => !memory && !copyOf && Boolean(ownerFor(table)),
    recordCapabilities(table) {
      const schemaTable = schemaTables.includes(table);
      const writable =
        !blocked &&
        (schemaTable
          ? settings.level === 'deep' && Boolean(schemaOwner)
          : memory || owners.has(table) || runtimeRows(table));
      return {
        create: writable,
        update: writable,
        delete: writable,
        ...(writable
          ? {}
          : {
              reason:
                blocked ??
                (schemaTable
                  ? 'Operation definitions require deep simulation and a declared schemaPath.'
                  : 'Declare an existing pack DATA location for this table, or use dry run.'),
            }),
      };
    },
    async load(initial) {
      let state;
      if (copyOf) {
        if (!memory) runtimeDigest = bytesHash(await io.readFile(runtimeFile));
        // The state of the owner holds the rows and the schema of the DATA files, with what was changed since. The store
        // owns the copy from here on: what it replaces later is not held by this reference.
        ({ state } = copyOf);
        delete copyOf.state;
        return state;
      }
      if (!memory) {
        keepFolder(path.dirname(runtimeFile));
        await io.mkdir(path.dirname(runtimeFile), { recursive: true });
        // Recovery rewrites the files its journal names: the state of a newer release is refused before it.
        const pending = await fs.access(journalFile).then(
          () => true,
          () => false,
        );
        if (pending)
          await readStateFile(runtimeFile, { sections: [] }).catch((error) => {
            if (error.code === 'StateVersion') throw error;
          });
        await recoverTransactionalFiles({ journalFile, files: allFiles, io, onReclaim: diagnostic });
        ({ state, digest: runtimeDigest } = await loadCheckpoint(runtimeFile, io));
      }
      // Loaded records are already detached. A dry run or first start still owns a copy of the caller's seed.
      state ??= cloneStateData(initial);
      for (const entry of descriptors) {
        const raw = await io.readFile(entry.file);
        const text = savedText(raw.toString('utf8'), entry.file);
        try {
          entry.document = JSON.parse(text);
        } catch {
          throw fail(`Pack DATA file is not valid JSON: ${entry.file}.`);
        }
        entry.digest = bytesHash(raw);
        if (entry.schemaPath) loadSchemaEntry(state, entry, metadataKeys, schemaTables, authoritativeSchemaRecords);
      }
      state.tables ??= {};
      for (const entry of descriptors) loadEntryTables(state, entry, owners, runtimeTables, validateRows);
      stampSeededVersions(state, owners.keys());
      return state;
    },
    activate(state) {
      if (active) return;
      active = true;
      capture(state);
      initialRows = new Map(baselineRows);
      for (const [table, rows] of Object.entries(state.tables ?? {})) {
        const idColumn = state.mappings?.[table]?.idColumn;
        const mapping = { idColumn, tableType: state.mappings?.[table]?.tableType };
        initialRecords.set(table, {
          idColumn,
          mapping,
          rows: new Map(rows.map((row) => [rowIdentity(row, mapping), recordHash(table, row)])),
        });
      }
    },
    /** Runs fn, a publication of sources, without the pack checks. `tables` names the only tables it can write. */
    async bootstrap(fn, stateOf, { tables } = {}) {
      if (sourcePublications.getStore()?.active) return fn();
      const publication = { active: true };
      return sourcePublications.run(publication, async () => {
        try {
          const result = await fn();
          if (stateOf && tables) capture(stateOf(), dirtyRowHashes(stateOf(), baselineRows, tables), schemaHash);
          else if (stateOf) capture(stateOf());
          return result;
        } finally {
          publication.active = false;
        }
      });
    },
    /** Runs fn, which changes the rows of a state that has just been loaded. */
    async starting(fn) {
      const start = { active: true };
      try {
        return await starts.run(start, fn);
      } finally {
        start.active = false;
      }
    },
    async save(state, { tables } = {}) {
      if (blocked) throw fail(blocked, 'PersistenceRecoveryRequired', 500);
      const sourcePublication = sourcePublications.getStore()?.active === true;
      const presetSchema = presetApplications.getStore()?.active === true;
      const currentSchema = schemaHashes(state, platformMappings),
        checked = active && !sourcePublication,
        restChanged = checked && currentSchema.rest !== schemaHash.rest,
        schemaDiffers = restChanged || (checked && currentSchema.mappings !== schemaHash.mappings);
      // A preset's mappings pass at every level; whatever schema differs is written to the schema owner in deep.
      assertSchemaWritable(presetSchema ? restChanged : schemaDiffers, settings.level, schemaOwner);
      const schemaChanged = schemaDiffers && settings.level === 'deep' && Boolean(schemaOwner);
      if (memory) {
        schemaHash = currentSchema;
        reportCache = null;
        return;
      }
      // ponytail: the schema hash above stays whole-state (schema changes are refused below deep simulation even in
      // dry run, and sections have no row journal); only row hashing is limited to the transaction's tables.
      const rows = rowsForSave(tables, active, sourcePublication, state, baselineRows);
      const changed = changedRows(active, sourcePublication, baselineRows, rows, schemaDiffers);
      const starting = starts.getStore()?.active;
      for (const table of changed) assertWritableTable(table, ownerFor, schemaOwner, schemaTables, starting);
      const documents = copyOf ? checkedCopyRows(changed, state) : changedDocuments(changed, state, schemaChanged);
      const entries = [...documents].map(([entry, value]) => ({
        file: entry.file,
        value,
        expectedDigest: entry.digest,
        existingOnly: true,
      }));
      for (const entry of documents.keys())
        await keepOriginal(entry.file, { inMemory: true, ours: () => holds(entry.file, () => entry.digest) });
      await keepOriginal(runtimeFile, { ours: () => holds(runtimeFile, () => runtimeDigest) });
      entries.push({ file: runtimeFile, value: state, expectedDigest: runtimeDigest });
      try {
        publishing = publishTransactionalFiles({
          entries,
          journalFile,
          io,
          verify: verifyFiles,
          allowedFiles: allFiles,
          onReclaim: diagnostic,
        });
        const published = await publishing;
        runtimeDigest = updatePublishedFiles(published, runtimeFile, runtimeDigest, descriptors, documents);
        capture(state, rows, currentSchema);
        markAuthoritativeSchema(schemaChanged, schemaTables, authoritativeSchemaRecords);
        registerChangedOwners(changed, ownerFor, owners, state.mappings);
      } catch (error) {
        if (error.code === 'PersistenceRecoveryRequired') {
          blocked = error.message;
          reportCache = null;
        }
        throw error;
      }
    },
    report(state) {
      if (reportCache) return structuredClone(reportCache);
      const current = rowHashes(state);
      const dirtyTables = [...new Set([...initialRows.keys(), ...current.keys()])].filter(
        (table) => initialRows.get(table) !== current.get(table),
      );
      const dirtyRecords = dirtyTables.reduce((total, table) => {
        const before = initialRecords.get(table),
          idColumn = state.mappings?.[table]?.idColumn ?? before?.idColumn;
        const mapping = state.mappings?.[table] ?? before?.mapping;
        const after = new Map(
          (state.tables?.[table] ?? []).map((row) => [rowIdentity(row, mapping, idColumn), recordHash(table, row)]),
        );
        return (
          total +
          [...new Set([...(before?.rows.keys() ?? []), ...after.keys()])].filter(
            (id) => before?.rows.get(id) !== after.get(id),
          ).length
        );
      }, 0);
      reportCache = {
        ...simulationReport(settings),
        ...(copyOf && !memory ? { recordPersistence: 'local-state' } : {}),
        schemaChanges: settings.level === 'deep' && Boolean(schemaOwner),
        controlPlanePersistence: memory ? 'memory' : 'private-local-state',
        ready: !blocked,
        ...(blocked ? { reason: blocked } : {}),
        targets: descriptors.map((entry) => ({
          packId: entry.packId,
          file: entry.file,
          tables: [...owners].filter(([, owner]) => owner.entry === entry).map(([table]) => table),
          newTables: Boolean(entry.newTablesPath),
          schema: Boolean(entry.schemaPath),
        })),
        dirtyRecords,
        dirtyTables,
      };
      return structuredClone(reportCache);
    },
  };
}
