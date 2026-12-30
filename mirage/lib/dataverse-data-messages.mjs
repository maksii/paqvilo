import { bindOrganizationHook } from './store-hooks.mjs';
import { cloneStateData } from './state-clone.mjs';
// Dataverse data messages: the recycle bin (the delete record hook, Restore, EmptyRecycleBin) and the classic import job
// (ParseImport, TransformImport, ImportRecordsImport). Assumptions: undocumented error codes and message texts, the
// privilege names, and the asyncoperation operationtype values chosen below.
import { randomUUID } from 'node:crypto';
import { DataError } from './data-error.mjs';
import { unsupportedTable } from './dataverse-operation-signatures.mjs';
import { stampMs, systemClock } from './runtime-clock.mjs';
import { contextUrl, parseDataverseRoute, parsePrefer } from './dataverse-odata.mjs';
import { fieldKind, guidKey } from './dataverse-values.mjs';
import { parseNumericLiteral } from './exact-numeric.mjs';

import { fileColumnKind } from './dataverse-files.mjs';
import { denied } from './dataverse-fls.mjs';
import { parseEntityReference } from './entity-reference.mjs';
import { parseXmlDocument, xmlEscapeAttribute } from './fetchxml-engine.mjs';
import { registerInternalMessage } from './dataverse-addon-common.mjs';
import { requireMetadataPrivilege } from './dataverse-metadata-relationships.mjs';

const CRM = 'Microsoft.Dynamics.CRM.';
const BIND = '@odata.bind';
// A stored date from the wall clock, held across a small backward step of it (runtime-clock.mjs stampMs).
// These rows are stamped from the system clock, so they keep a hold of their own: sharing the store's hold would let
// wall time into the stamps of a store that runs on a fixed clock.
const systemStamps = {};
const nowIso = () => new Date(stampMs(systemStamps, systemClock)).toISOString();
const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });
const bodyOf = (c) => {
  if (typeof c.body !== 'string') return c.body ?? {};
  try {
    return JSON.parse(c.body || '{}');
  } catch {
    throw invalid('Request body is not valid JSON.');
  }
};
/** Whether a value reads as a number of at least one; an absent or non-numeric value does not. */
const isAtLeastOne = (value) => Number(value) >= 1;
const reply = (c, name, fields) => ({
  status: 200,
  body: { '@odata.context': contextUrl(c.origin, c.version, `${CRM}${name}Response`), ...fields },
});

// --- Recycle bin
// EmptyRecycleBin requires System Administrator. prvBulkDelete is used only in the refusal error, whose native shape is
// not known.
const RECYCLE_PRIVILEGE = 'prvBulkDelete';
const REFERENCE = 'deleteditemreference';
const NEVER_RECYCLED = new Set([REFERENCE, 'recyclebinconfig']);

// A table is recycled when its recyclebinconfig row is Active and ready; a table with no row of its own takes the
// 'organization' row (the default). No row at all means the table is not recycled.
function recycleBinEnabled(store, logical) {
  const rows = store.state.tables.recyclebinconfig ?? [];
  const row =
    rows.find((r) => r.name === logical) ??
    rows.find((r) => r.bintablename === logical) ??
    rows.find((r) => r.name === 'organization') ??
    rows.find((r) => r.bintablename === 'organization');
  return Boolean(row) && Number(row.statecode) === 0 && row.isreadyforrecyclebin === true;
}

// The reference row points at a stored JSON snapshot of the deleted row, kept as a file on the reference (deletedrecords).
// Assumptions: the snapshot's file name and mime type; the reference's statecode/statuscode values.
function writeReference(store, entries, identity) {
  const root = entries.at(-1);
  if (!root) return;
  const mapping = store.resolveMapping(root.logicalName),
    snapshot = root.row,
    id = snapshot[mapping.idColumn];
  const refId = randomUUID();
  const name = `${mapping.logicalName}.json`;
  const data = Buffer.from(JSON.stringify(entries));
  const fileId = randomUUID();
  store.state.dataverse ??= {};
  store.state.dataverse.files ??= {};
  store.state.dataverse.files[fileId] = {
    entity: REFERENCE,
    recordId: refId,
    column: 'deletedrecords',
    name,
    mimeType: 'application/json',
    size: data.length,
    data: data.toString('base64'),
    createdOn: nowIso(),
  };
  store.state.tables[REFERENCE] ??= [];
  store.insertRow(REFERENCE, store.state.tables[REFERENCE], {
    deleteditemreferenceid: refId,
    name: String(snapshot[mapping.nameColumn] ?? id),
    deletedobject: id,
    deletedobjectidtype: mapping.logicalName,
    deletedrecords: fileId,
    deletedrecords_name: name,
    validforrestore: true,
    totalrecords: entries.length,
    processedrecords: entries.length,
    statecode: 0,
    statuscode: 1,
    createdon: nowIso(),
    createdby: identity?.dataverse?.callerId,
  });
}

const snapshotsOf = (store, reference) => {
  const file = store.state.dataverse?.files?.[reference.deletedrecords];
  if (!file) return [];
  const value = JSON.parse(Buffer.from(file.data, 'base64').toString('utf8'));
  return Array.isArray(value) ? value : [{ logicalName: reference.deletedobjectidtype, row: value }];
};
export function binRows(store, logical) {
  return (store.state.tables[REFERENCE] ?? [])
    .filter((ref) => ref.validforrestore)
    .flatMap((ref) => snapshotsOf(store, ref))
    .filter((entry) => entry.logicalName === logical)
    .map((entry) => cloneStateData(entry.row));
}
const retainedRows = (store, logical) => cloneStateData(store.state.dataverse?.retained?.[logical] ?? []);
// An export reads the retained data source only, and an organization without a retention store has none (recorded
// 2026-12-23, two runs, administrator and reader alike).
function assertRetainedExport(store, fetch) {
  if (!/^retained$/i.test(fetch.attrs.datasource ?? ''))
    throw invalid('Only FetchXml with datasource retained, i.e retained data is allowed for export.', '0x80040265');
  if (store.state.dataverse?.retained === undefined)
    throw invalid('Insights store database is not provisioned for this organization.', '0x80040265');
}
const eligible = (mapping) =>
  !NEVER_RECYCLED.has(mapping.logicalName) &&
  !/^(?:elastic|virtual)$/i.test(mapping.tableType ?? '') &&
  !mapping.isVirtual;
const targetRef = (store, target) => {
  const type = String(target?.['@odata.type'] ?? '').replace(/^#?Microsoft\.Dynamics\.CRM\./, '');
  if (type) {
    const mapping = store.resolveMapping(type),
      id = guidKey(target[mapping.idColumn]);
    if (!id) throw invalid('Target must carry the entity primary key.');
    return { mapping, id };
  }
  const reference = typeof target === 'string' ? target : target?.['@odata.id'];
  const parsed =
    typeof reference === 'string' &&
    parseEntityReference(
      reference
        .trim()
        .replace(/^https?:\/\/[^/]+/i, '')
        .replace(/^\/?api\/data\/v\d+\.\d+\//i, ''),
    );
  if (!parsed?.id) throw invalid('Target must identify a record.');
  return { mapping: store.resolveMapping(parsed.entitySet ?? parsed.set ?? parsed.entity), id: guidKey(parsed.id) };
};

// Deletes a reference and its snapshot file; the caller holds the transaction.
function dropReference(store, key) {
  store.state.dataverse ??= {};
  store.state.dataverse.files ??= {};
  const files = store.state.dataverse.files;
  const rows = store.state.tables[REFERENCE] ?? [];
  const index = rows.findIndex((r) => guidKey(r.deleteditemreferenceid) === key);
  if (index < 0) return;
  const [row] = rows.splice(index, 1);
  if (row.deletedrecords && files[row.deletedrecords]) delete files[row.deletedrecords];
}

// Restore takes the deleted record as Target; a deleteditemreference target is accepted too.
// The documented conflict codes distinguish primary keys, alternate keys, removed choices and missing lookups;
// the refusal text and status are guesses where the reference gives no wire response.
function cascadeSnapshotExists(store, target) {
  return (store.state.tables[REFERENCE] ?? []).some((reference) =>
    snapshotsOf(store, reference).some(
      (entry) =>
        entry.logicalName === target.mapping.logicalName && guidKey(entry.row[target.mapping.idColumn]) === target.id,
    ),
  );
}

// The options a stored value names: a Yes/No value is option 1 or 0, a multiselect choice lists several.
const choiceValues = (value) =>
  typeof value === 'boolean'
    ? [String(Number(value))]
    : String(value)
        .split(',')
        .map((part) => part.trim());
const isKnownTable = (store, name) => {
  try {
    return Boolean(store.resolveMapping(name));
  } catch {
    return false;
  }
};
function validateRestoreField(store, mapping, row, column, definition) {
  const value = row[column]?.id ?? row[column];
  if (value == null) return;
  if (
    definition.options?.length &&
    definition.optionSetOpen !== true &&
    !choiceValues(value).every((held) =>
      definition.options.some((option) => String(option.value ?? option.Value) === held),
    )
  )
    throw invalid(
      'Picklist value not valid, please add the invalid value back to the picklist before restoring record. See inner exception for details.',
      '0x80049949',
    );
  // A target table that is not part of this organization cannot be checked.
  const targets = (definition.targets ?? definition.lookupTargets)?.filter((name) => isKnownTable(store, name));
  if (
    targets?.length &&
    !targets.some((name) => {
      const targetMapping = store.resolveMapping(name);
      return (store.state.tables[name] ?? []).some(
        (targetRow) => guidKey(targetRow[targetMapping.idColumn]) === guidKey(value),
      );
    })
  )
    throw invalid(
      `Entity with id '${value}' and logical name '${targets[0]}' does not exist. We cannot restore the reference '${column}' that must be restored as part of this Restore call.`,
      '0x80049959',
    );
}

// Every column of a table: the mapping's own and the ones a Solution source defines.
const columnsOf = (api, mapping) => api.store.fieldDefinitions(mapping.logicalName, api.metadataFields);
// The columns an import file can fill: also the platform's own writable ones, which a Solution export does not state.
const PLATFORM_IMPORT_COLUMNS = ['ownerid', 'transactioncurrencyid', 'importsequencenumber', 'overriddencreatedon'];
function importableColumns(api, mapping) {
  const platform = api.store.platformFields?.(mapping.logicalName) ?? {};
  const own = PLATFORM_IMPORT_COLUMNS.filter((name) => Object.hasOwn(platform, name));
  return { ...Object.fromEntries(own.map((name) => [name, platform[name]])), ...columnsOf(api, mapping) };
}

// The Target columns pass the store's create reader: normalizeRecord resolves @odata.bind keys to lookups and refuses
// undeclared ones, coerceRecord converts values and refuses mistyped ones. The reader keeps a column the table does not
// declare, so that case is refused here with the create path's unknown-property error.
const unknownColumn = (mapping, name) =>
  new DataError(
    `Error identified in Payload provided by the user for Entity :'${mapping.entitySet}', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : Microsoft.Crm.CrmException: Invalid property '${name}' was found in entity '${CRM}${mapping.logicalName}'.`,
    400,
    'InvalidRequest',
    { innerCode: '0x80048d19' },
  );
function overrideRow(api, c, mapping, target) {
  const { store } = api;
  const data = {};
  for (const [name, value] of Object.entries(target)) {
    if (name.startsWith('@odata.')) continue;
    if (
      name !== mapping.idColumn &&
      !name.endsWith(BIND) &&
      !store.fieldDefinition(mapping.logicalName, name, api.metadataFields)
    )
      throw unknownColumn(mapping, name);
    data[name] = value;
  }
  const row = store.normalizeRecord(mapping, data, c.identity, api.metadataFields);
  store.coerceRecord(mapping, row, {
    coerce: true,
    metadata: api.metadataFields,
    dataverseWebApi: true,
    dataverseHttpReader: c.dataverseHttpReader,
  });
  return row;
}

// The Target columns are written as a create. Each one needs that column's create permission (api.fieldSecurity, the check
// a create runs), and the lookups bound in Target need Append and AppendTo, the owner Assign (api.records).
function authorizeOverride(api, c, mapping, recordId, override) {
  const fls = api.fieldSecurity;
  for (const column of Object.keys(override))
    if (fls && !fls.canWrite(c.user, mapping.logicalName, column, 'create', recordId))
      throw denied('create', c.user, column, mapping.logicalName);
  api.records.authorizeLookupValues(c, mapping, override);
}

function restoreEntry(api, c, entry, root, snapshot) {
  const { store } = api;
  const row = entry === root ? snapshot : entry.row,
    mapping = store.resolveMapping(entry.logicalName),
    rows = (store.state.tables[mapping.logicalName] ??= []);
  api.principals.authorize({ user: c.user, entity: mapping.logicalName, operation: 'create', row, mapping });
  if (rows.some((item) => guidKey(item[mapping.idColumn]) === guidKey(row[mapping.idColumn])))
    throw invalid(
      `Please delete the existing conflicting record '${mapping.logicalName}' with primary key '${mapping.idColumn}' and primary key value '${row[mapping.idColumn]}' before attempting restore.`,
      '0x80049939',
    );
  try {
    store.assertAlternateKeys(mapping, row, rows, -1);
  } catch (error) {
    if (error.code !== 'DuplicateRecord') throw error;
    throw invalid(
      `Duplicate entity key preventing restore of record '${mapping.logicalName}' with primary key '${mapping.idColumn}' and primary key value '${row[mapping.idColumn]}'. See inner exception for entity key details.`,
      '0x80049929',
    );
  }
  for (const [column, definition] of Object.entries(columnsOf(api, mapping)))
    validateRestoreField(store, mapping, row, column, definition);
  store.insertRow(mapping.logicalName, rows, cloneStateData(row));
}

function restore(api) {
  return async (c) => {
    const { store } = api;
    const input = bodyOf(c);
    const target = targetRef(store, input.Target);
    // A table the recycle bin does not keep has no Restore processor (recorded native gaps ops.restore-recycle-bin).
    if (target.mapping.logicalName !== REFERENCE && !recycleBinEnabled(store, target.mapping.logicalName))
      throw unsupportedTable('Restore', target.mapping.logicalName);
    const references = store.state.tables[REFERENCE] ?? [];
    const ref = references.find((r) =>
      target.mapping.logicalName === REFERENCE
        ? guidKey(r.deleteditemreferenceid) === target.id
        : r.deletedobjectidtype === target.mapping.logicalName && guidKey(r.deletedobject) === target.id,
    );
    if (!ref) {
      if (cascadeSnapshotExists(store, target)) {
        throw invalid('A record deleted by a cascade is restored with its parent.');
      }
      throw new DataError(`${REFERENCE} With Id = ${target.id} Does Not Exist`, 404, 'NotFound', {
        innerCode: '0x80040217',
      });
    }
    if (!ref.validforrestore) throw invalid('The deleted record cannot be restored.');
    const entries = snapshotsOf(store, ref);
    if (!entries.length) throw invalid('The deleted record has no stored data.');
    const root = entries.at(-1),
      logical = root.logicalName,
      mapping = store.resolveMapping(logical);
    // The snapshot row decides whether the caller may create it, before any Target value is read.
    api.principals.authorize({ user: c.user, entity: logical, operation: 'create', row: root.row, mapping });
    const override = target.mapping.logicalName === REFERENCE ? {} : overrideRow(api, c, mapping, input.Target ?? {});
    authorizeOverride(api, c, mapping, root.row[mapping.idColumn], override);
    // The row comes back with its own files: a value for a file column is left out, as in every write.
    for (const name of Object.keys(override)) if (fileColumnKind(mapping, name) === 'file') delete override[name];
    const snapshot = { ...root.row, ...override };
    store.assertStateStatus(mapping, snapshot, { metadata: api.metadataFields });
    const id = snapshot[mapping.idColumn];
    await api.change(() =>
      store.transact(
        () => {
          for (const entry of [...entries].reverse()) restoreEntry(api, c, entry, root, snapshot);
          dropReference(store, guidKey(ref.deleteditemreferenceid));
        },
        { isolated: true },
      ),
    );
    return reply(c, 'Restore', { id });
  };
}

// EmptyRecycleBin (System Administrator only) deletes every reference and answers the count.
function emptyRecycleBin(api) {
  return async (c) => {
    const { store } = api;
    if (!api.principals.holdsRole(c.user, 'System Administrator'))
      throw api.principals.deniedError(c.user, RECYCLE_PRIVILEGE, REFERENCE);
    const keys = (store.state.tables[REFERENCE] ?? []).map((r) => guidKey(r.deleteditemreferenceid));
    await api.change(() =>
      store.transact(
        () => {
          for (const key of keys) {
            const reference = (store.state.tables[REFERENCE] ?? []).find(
              (row) => guidKey(row.deleteditemreferenceid) === key,
            );
            for (const entry of snapshotsOf(store, reference)) {
              const mapping = store.resolveMapping(entry.logicalName);
              for (const [fileId, file] of Object.entries(store.state.dataverse?.files ?? {}))
                if (file.entity === entry.logicalName && sameId(file.recordId, entry.row[mapping.idColumn]))
                  delete store.state.dataverse.files[fileId];
            }
            dropReference(store, key);
          }
        },
        { isolated: true },
      ),
    );
    return reply(c, 'EmptyRecycleBin', { DeletedCount: keys.length });
  };
}

// --- Import
// Choice values of importfile.processingstatus and asyncoperation.operationtype.
const STATUS = { parsingComplete: 3, transformationComplete: 8, importComplete: 11 };
const OPERATION = { importFileParse: 3, import: 5 }; // assumed: TransformImport and ImportRecordsImport share 5
const LOG_PHASE_TRANSFORM = 1;
const LOG_PHASE_CREATE = 2; // importlog.logphasecode: 0 parse, 1 transform, 2 create, 3 update

// CSV fields use the standard importfile delimiter choices, including doubled quotes and CR/LF/CRLF line endings.
function consumeCsvCharacter(text, index, delimiter, quote, state) {
  const ch = text[index];
  if (state.quoted) {
    if (ch !== quote) state.field += ch;
    else if (text[index + 1] === quote) {
      state.field += quote;
      return index + 1;
    } else state.quoted = false;
  } else if (quote && ch === quote) state.quoted = true;
  else if (ch === delimiter) {
    state.row.push(state.field);
    state.field = '';
  } else if (ch === '\n' || ch === '\r') {
    if (ch === '\r' && text[index + 1] === '\n') index++;
    state.row.push(state.field);
    state.rows.push(state.row);
    state.row = [];
    state.field = '';
  } else state.field += ch;
  return index;
}

export function parseCsv(text, { delimiter = ',', quote = '"' } = {}) {
  const state = { rows: [], row: [], field: '', quoted: false };
  for (let i = 0; i < text.length; i++) {
    i = consumeCsvCharacter(text, i, delimiter, quote, state); // NOSONAR: loop cursor is advanced in the body on purpose
  }
  if (state.field !== '' || state.row.length) {
    state.row.push(state.field);
    state.rows.push(state.row);
  }
  return state.rows.filter((r) => !(r.length === 1 && r[0] === ''));
}
const csvOf = (file) =>
  parseCsv(String(file.content ?? ''), {
    delimiter: { 1: ':', 2: ',', 3: '\t', 4: ';' }[file.fielddelimitercode] ?? ',',
    quote: { 1: '"', 2: '', 3: "'" }[file.datadelimitercode] ?? '"',
  });
const idOf = (value) => guidKey(value?.id ?? value);
const sameId = (a, b) => idOf(a) != null && idOf(a) === idOf(b);
const mapOf = (store, file) => {
  if (!file.importmapid) return null;
  const map = (store.state.tables.importmap ?? []).some((row) => sameId(row.importmapid, file.importmapid));
  if (!map) throw invalid('The import map does not exist.');
  return (store.state.tables.columnmapping ?? []).filter(
    (row) =>
      sameId(row.importmapid, file.importmapid) &&
      row.targetentityname === file.targetentityname &&
      Number(row.processcode ?? 1) === 1 &&
      (!row.sourceentityname || !file.sourceentityname || row.sourceentityname === file.sourceentityname),
  );
};
const logFailure = (store, file, phase, line, message) => {
  store.state.tables.importlog ??= [];
  return store.insertRow('importlog', store.state.tables.importlog, {
    importlogid: randomUUID(),
    importfileid: file.importfileid,
    linenumber: line,
    logphasecode: phase,
    errordescription: message,
    errornumber: 0,
    createdon: nowIso(),
  });
};

// The import's files, in table order.
const filesOfImport = (store, importId) =>
  (store.state.tables.importfile ?? []).filter((f) => sameId(f.importid, importId));

// Each job runs as a system job of dataverse-async. The asyncoperation row carries regardingobjectid = the import.
function importJob(api, { name, operation, importId, callerId, work }) {
  return api.systemJob({ name, operationtype: operation, regardingobjectid: importId, callerId }, work);
}

function asImportAction(api, name, operation, workFor) {
  return async (c) => {
    const { store } = api;
    const importId = c.target?.id ?? guidKey(bodyOf(c).ImportId);
    if (!importId) throw invalid('ImportId is required.');
    const importRow = rowById(api, c, 'import', importId);
    authorize(api, c, 'import', 'update', importRow);
    const files = filesOfImport(store, importId);
    if (!files.length) throw new DataError(`import With Id = ${importId} has no import file.`, 400, 'InvalidRequest'); // native message text not known
    for (const file of files) authorize(api, c, 'importfile', 'update', file);
    const jobId = await importJob(api, {
      name,
      operation,
      importId,
      callerId: c.caller?.systemuserid ?? c.user?.systemuserid,
      work: () => workFor({ c, files: filesOfImport(store, importId) }),
    });
    return {
      status: 200,
      body: {
        '@odata.context': contextUrl(c.origin, c.version, 'asyncoperations/$entity'),
        '@odata.type': `#${CRM}asyncoperation`,
        asyncoperationid: jobId,
      },
    };
  };
}

// Writes one importfile field set inside the job's transaction.
const setFile = (api, file, values) =>
  api.change(() =>
    api.store.transact(
      () => {
        const row = (api.store.state.tables.importfile ?? []).find(
          (r) => guidKey(r.importfileid) === guidKey(file.importfileid),
        );
        if (row) Object.assign(row, values);
      },
      { isolated: true },
    ),
  );

// ParseImport: reads each file's header line and row count. Assumption: the header is stored comma-joined in headerrow.
function parseWork(api) {
  return async ({ files }) => {
    for (const file of files) {
      const rows = csvOf(file);
      const header =
        file.isfirstrowheader === false ? (rows[0] ?? []).map((_, i) => `Column${i + 1}`) : (rows[0] ?? []);
      await setFile(api, file, {
        headerrow: header.join(','),
        parsedtablecolumnsnumber: header.length,
        totalcount: Math.max(0, rows.length - (file.isfirstrowheader === false ? 0 : 1)),
        processingstatus: STATUS.parsingComplete,
      });
    }
    return `${files.length} import file(s) parsed`;
  };
}

// TransformImport: a file that parsed moves to Transformation Complete. Attribute mapping happens in ImportRecordsImport.
function transformWork(api) {
  return async ({ files }) => {
    for (const file of files) {
      if (file.processingstatus !== STATUS.parsingComplete) throw invalid('The import file has not been parsed.'); // native wording and code not known
      try {
        const columns = mapOf(api.store, file),
          target = importableColumns(api, api.store.resolveMapping(file.targetentityname));
        if (columns?.some((column) => !Object.hasOwn(target, column.targetattributename)))
          throw invalid('An import map target attribute does not exist.');
      } catch (error) {
        await api.change(() =>
          api.store.transact(() => logFailure(api.store, file, LOG_PHASE_TRANSFORM, 0, error.message), {
            isolated: true,
          }),
        );
        await setFile(api, file, { processingstatus: 6 });
        throw error;
      }
      await setFile(api, file, { processingstatus: STATUS.transformationComplete });
    }
    return `${files.length} import file(s) transformed`;
  };
}

function importFieldValue(store, file, column, cell) {
  const field = column?.targetattributename;
  if (!field || cell === undefined || cell === '') return null;
  let value = cell;
  const choices = (store.state.tables.picklistmapping ?? []).filter(
    (row) => sameId(row.columnmappingid, column.columnmappingid) && Number(row.processcode ?? 1) === 1,
  );
  if (choices.length) {
    const choice = choices.find((row) => String(row.sourcevalue) === cell);
    if (!choice) throw invalid(`No picklist mapping for '${cell}'.`);
    value = choice.targetvalue;
  }
  const lookups = (store.state.tables.lookupmapping ?? []).filter(
    (row) => sameId(row.columnmappingid, column.columnmappingid) && Number(row.processcode ?? 1) === 1,
  );
  if (lookups.length) {
    if (lookups.some((lookup) => Number(lookup.lookupsourcecode) !== 1))
      throw invalid('Source-file lookup mappings require an imported source-row adapter.');
    const match = lookups
      .map((lookup) => {
        const target = store.resolveMapping(lookup.lookupentityname);
        const row = (store.state.tables[target.logicalName] ?? []).find(
          (row) => String(row[lookup.lookupattributename]) === cell,
        );
        return row ? { id: row[target.idColumn], logical_name: target.logicalName } : null;
      })
      .find(Boolean);
    if (!match) throw invalid(`No lookup mapping for '${cell}'.`);
    value = match;
  }
  if (field === 'ownerid' && file.importmapid) {
    const owner = (store.state.tables.ownermapping ?? []).find(
      (row) =>
        sameId(row.importmapid, file.importmapid) &&
        row.sourcesystemusername === cell &&
        Number(row.processcode ?? 1) === 1,
    );
    if (owner) value = { id: owner.targetsystemuserid, logical_name: 'systemuser' };
  }
  return { field, value };
}

// The text of a cell as the number a decimal, money or double column takes. Other text stays as it is and is refused.
const NUMBER_TEXT = /^[+-]?(?=\.?\d)\d*(?:\.\d*)?$/;
const cellNumber = (definition, value) =>
  typeof value === 'string' &&
  ['decimal', 'money', 'double'].includes(fieldKind(definition)) &&
  NUMBER_TEXT.test(value.trim())
    ? parseNumericLiteral(value.trim())
    : value;

// The row a cell of a lookup or owner column names by its id. A name needs a lookup or owner mapping of the import map.
function cellReference(store, mapping, field, definition, value) {
  const id = guidKey(value);
  if (!id) throw invalid(`The column '${field}' takes the id of a row. '${value}' needs a mapping in the import map.`);
  const related = Object.values(mapping.relationships ?? {}).filter((rel) => rel?.many === false && rel.from === field),
    owners = field === 'ownerid' ? ['systemuser', 'team'] : [],
    named = [definition?.targets, definition?.lookupTargets, related.map((rel) => rel.entity), owners],
    targets = (named.find((names) => names?.length) ?? []).filter((name) => isKnownTable(store, name));
  if (!targets.length) throw invalid(`The column '${field}' names no table of this organization.`);
  const holds = (name) => {
    const { logicalName, idColumn } = store.resolveMapping(name);
    return (store.state.tables[logicalName] ?? []).some((row) => sameId(row[idColumn], id));
  };
  return { id, logical_name: targets.length > 1 ? (targets.find(holds) ?? targets[0]) : targets[0] };
}

function importRowData(store, file, { mapping, fields, definitions }, cells) {
  const data = {};
  for (const [index, column] of fields.entries()) {
    const mapped = importFieldValue(store, file, column, cells[index]);
    if (!mapped) continue;
    const { field, value } = mapped,
      definition = definitions[field];
    data[field] =
      typeof value === 'string' && fieldKind(definition) === 'lookup'
        ? cellReference(store, mapping, field, definition, value.trim())
        : cellNumber(definition, value);
  }
  return data;
}

function importedRowRequest(api, c, mapping, data) {
  const { store } = api;
  store.coerceRecord(mapping, data, { metadata: api.metadataFields });
  for (const [field, value] of Object.entries(data)) {
    if (!value || typeof value !== 'object' || !value.id || !value.logical_name) continue;
    const target = store.resolveMapping(value.logical_name);
    delete data[field];
    data[`${field}@odata.bind`] = `/${target.entitySet}(${value.id})`;
  }
  const url = new URL(`${c.origin}/api/data/${c.version}/${mapping.entitySet}`);
  return api.records.handle({
    ...c,
    method: 'POST',
    // The row below is the request body; the action's own payload is not read again.
    payload: undefined,
    url,
    route: parseDataverseRoute(url.pathname),
    body: data,
    headers: { 'content-type': 'application/json' },
    prefer: parsePrefer(undefined),
  });
}

// The column of the table each header of a file fills: the one the import map names, or without a map the one it is named
// after. Null for a header without a column.
function importedColumns(definitions, header, columns) {
  const plain = (name) => String(name).trim().toLowerCase();
  const named = new Map(Object.keys(definitions).map((name) => [name.toLowerCase(), { targetattributename: name }]));
  return header.map(
    (name) =>
      (columns
        ? columns.find((column) => plain(column.sourceattributename) === plain(name))
        : named.get(plain(name))) ?? null,
  );
}

// A header without a column is logged for the file's header line, and the values under it are left out. How Dataverse
// reports one is not recorded.
async function logUnknownHeaders(api, file, header, fields) {
  const unknown = header.filter((_, index) => !fields[index]);
  if (!unknown.length) return;
  await api.change(() =>
    api.store.transact(
      () => {
        for (const name of unknown)
          logFailure(
            api.store,
            file,
            LOG_PHASE_TRANSFORM,
            1,
            `The column '${String(name).trim()}' of the import file matches no column of ${file.targetentityname} that an import fills.`,
          );
      },
      { isolated: true },
    ),
  );
}

// The lines of a file, the column of each value, and the number of the first line; an unknown header is logged.
async function importedTable(api, file, mapping) {
  const rows = csvOf(file),
    first = rows[0] ?? [],
    named = file.isfirstrowheader !== false,
    definitions = importableColumns(api, mapping),
    header = named ? first : first.map((_, index) => `Column${index + 1}`),
    fields = importedColumns(definitions, header, mapOf(api.store, file));
  await logUnknownHeaders(api, file, header, fields);
  return { body: named ? rows.slice(1) : rows, firstLine: named ? 2 : 1, mapping, fields, definitions };
}

// ImportRecordsImport applies configured column, picklist, system lookup and owner mappings. Without an import map,
// logical column names remain the fallback. A failed row is logged and subsequent rows continue.
function importWork(api, c) {
  return async ({ files }) => {
    const { store } = api;
    let created = 0;
    let failed = 0;
    for (const file of files) {
      let fileCreated = 0,
        fileFailed = 0;
      const logical = String(file.targetentityname ?? '');
      const mapping = store.resolveMapping(logical);
      // The file may name the owner of each row, whose create tests it (importedRowRequest).
      api.principals.authorize({ user: c.user, entity: logical, operation: 'create', mapping, privilegeOnly: true });
      const { body, firstLine, ...columns } = await importedTable(api, file, mapping);
      let line = firstLine;
      // Without a column for any value the rows would be empty records.
      if (!columns.fields.some(Boolean)) fileFailed = body.length;
      for (const cells of fileFailed ? [] : body) {
        try {
          // CSV values pass the import transformer first, then the same caller-authorized record pipeline as a
          // normal Dataverse create. Its transaction supplies system stamps, lookup/FLS checks and real-time hooks.
          const data = importRowData(store, file, columns, cells);
          const result = await importedRowRequest(api, c, mapping, data);
          if (result.status >= 400) throw invalid(result.body?.error?.message ?? 'The imported row was refused.');
          fileCreated++;
        } catch (error) {
          fileFailed++;
          await api.change(() =>
            store.transact(
              () => {
                logFailure(store, file, LOG_PHASE_CREATE, line, error.message);
              },
              { isolated: true },
            ),
          );
        }
        line++;
      }
      created += fileCreated;
      failed += fileFailed;
      await setFile(api, file, {
        processingstatus: STATUS.importComplete,
        successcount: fileCreated,
        failurecount: fileFailed,
      });
    }
    return `${created} record(s) created, ${failed} failed`;
  };
}

const argsOf = (c) => ({ ...bodyOf(c), ...c.params });
const authorize = (api, c, logical, operation, row) =>
  api.principals.authorize({
    user: c.user,
    entity: logical,
    operation,
    row,
    mapping: api.store.resolveMapping(logical),
  });
const rowById = (api, c, logical, id) => {
  const mapping = api.store.resolveMapping(logical),
    row = (api.store.state.tables[logical] ?? []).find((row) => sameId(row[mapping.idColumn], id));
  if (!row)
    throw new DataError(`${logical} With Id = ${id} Does Not Exist`, 404, 'NotFound', { innerCode: '0x80040217' });
  authorize(api, c, logical, 'read', row);
  return row;
};
const parsedRows = (file) => {
  if (Number(file.processingstatus) < 3) throw invalid('The import file has not been parsed.');
  if (Number(file.processingstatus) === 11)
    throw invalid('Cannot access the parse table after the import has completed.');
  const rows = csvOf(file);
  return {
    columns: file.isfirstrowheader === false ? (rows[0] ?? []).map((_, i) => `Column${i + 1}`) : (rows[0] ?? []),
    rows: file.isfirstrowheader === false ? rows : rows.slice(1),
  };
};
const pageRows = (rows, page = 1, count = 5000) => {
  const p = Number(page ?? 1),
    n = Number(count ?? 5000);
  if (!Number.isSafeInteger(p) || p < 1 || !Number.isSafeInteger(n) || n < 1 || n > 5000)
    throw invalid('Paging requires a positive page and a count between 1 and 5000.');
  return rows.slice((p - 1) * n, p * n);
};
const childNodes = (node, name) => node?.children.filter((item) => item.name === name) ?? [];
const childText = (node, name) => childNodes(node, name)[0]?.text.trim() ?? '';
const nestedNodes = (node, wrapper, name) => childNodes(childNodes(node, wrapper)[0], name);
const processCode = (value) => ({ Process: 1, Ignore: 2, Internal: 3 })[value] ?? (Number(value) || 1);
const codeText = (value) => ({ 1: 'Process', 2: 'Ignore', 3: 'Internal' })[value] ?? 'Process';
const xmlText = (name, value) => `<${name}>${xmlEscapeAttribute(String(value ?? ''))}</${name}>`;

function importMappings(api) {
  return async (c) => {
    const { MappingsXml, ReplaceIds } = argsOf(c);
    if (typeof MappingsXml !== 'string' || !MappingsXml.trim()) throw invalid('MappingsXml is required.');
    const map = parseXmlDocument(MappingsXml, { root: 'Map' });
    authorize(api, c, 'importmap', 'create');
    const id = (node, attribute) =>
      ReplaceIds === false && guidKey(node.attrs[attribute]) ? guidKey(node.attrs[attribute]) : randomUUID();
    const mapId = id(map, 'ImportMapId'),
      row = {
        importmapid: mapId,
        name: map.attrs.Name ?? '',
        source: map.attrs.Source ?? '',
        description: childText(map, 'Description'),
        entitiesperfile: Number(childText(map, 'EntitiesPerFile')) || 1,
      };
    const put = (logical, value) => {
      authorize(api, c, logical, 'create');
      const mapping = api.store.resolveMapping(logical),
        rows = (api.store.state.tables[logical] ??= []);
      if (rows.some((existing) => sameId(existing[mapping.idColumn], value[mapping.idColumn])))
        throw invalid(`${logical} primary key already exists.`);
      api.store.insertRow(logical, rows, value);
    };
    await api.change(() =>
      api.store.transact(
        () => {
          put('importmap', row);
          for (const entity of nestedNodes(map, 'EntityMaps', 'EntityMap')) {
            const common = {
              importmapid: mapId,
              sourceentityname: entity.attrs.SourceEntityName ?? '',
              targetentityname: entity.attrs.TargetEntityName ?? '',
            };
            put('importentitymapping', {
              ...common,
              importentitymappingid: id(entity, 'ImportEntityMappingId'),
              processcode: processCode(entity.attrs.ProcessCode),
              dedupe: entity.attrs.Dedupe === 'true',
            });
            for (const column of nestedNodes(entity, 'AttributeMaps', 'AttributeMap')) {
              const columnId = id(column, 'ColumnMappingId');
              put('columnmapping', {
                ...common,
                columnmappingid: columnId,
                sourceattributename: childText(column, 'SourceAttributeName'),
                targetattributename: childText(column, 'TargetAttributeName'),
                processcode: processCode(childText(column, 'ProcessCode')),
              });
              for (const choice of nestedNodes(column, 'PicklistMaps', 'PicklistMap'))
                put('picklistmapping', {
                  picklistmappingid: id(choice, 'PicklistMappingId'),
                  columnmappingid: columnId,
                  sourcevalue: childText(choice, 'SourceValue'),
                  targetvalue: Number(childText(choice, 'TargetValue')),
                  processcode: processCode(childText(choice, 'ProcessCode')),
                });
              for (const lookup of nestedNodes(column, 'LookupMaps', 'LookupMap'))
                put('lookupmapping', {
                  lookupmappingid: id(lookup, 'LookupMappingId'),
                  columnmappingid: columnId,
                  lookupsourcecode: childText(lookup, 'LookupType') === 'Source' ? 0 : 1,
                  lookupentityname: childText(lookup, 'LookupEntityName'),
                  lookupattributename: childText(lookup, 'LookupAttributeName'),
                  processcode: processCode(childText(lookup, 'ProcessCode')),
                });
            }
            for (const owner of nestedNodes(entity, 'OwnerMaps', 'OwnerMap'))
              put('ownermapping', {
                ownermappingid: id(owner, 'OwnerMappingId'),
                importmapid: mapId,
                sourcesystemusername: childText(owner, 'SourceSystemUserName'),
                targetsystemuserid: childText(owner, 'TargetSystemUserId'),
                processcode: processCode(childText(owner, 'ProcessCode')),
              });
          }
        },
        { isolated: true },
      ),
    );
    return {
      status: 200,
      body: {
        '@odata.context': contextUrl(c.origin, c.version, 'importmaps/$entity'),
        '@odata.type': `#${CRM}importmap`,
        ...row,
      },
    };
  };
}

function exportMappings(api) {
  return (c) => {
    const map = rowById(api, c, 'importmap', c.target.id),
      exportIds = argsOf(c).ExportIds === true;
    const idAttr = (name, value) => (exportIds ? ` ${name}="${xmlEscapeAttribute(String(value))}"` : '');
    const rows = (logical, predicate) => (api.store.state.tables[logical] ?? []).filter(predicate);
    const entities = rows('importentitymapping', (row) => sameId(row.importmapid, map.importmapid));
    const attributeXml = (column) => {
      const picklists = rows('picklistmapping', (row) => sameId(row.columnmappingid, column.columnmappingid))
        .map(
          (row) =>
            `<PicklistMap${idAttr('PicklistMappingId', row.picklistmappingid)}>${xmlText('SourceValue', row.sourcevalue)}${xmlText('TargetValue', row.targetvalue)}${xmlText('ProcessCode', codeText(row.processcode))}</PicklistMap>`,
        )
        .join('');
      const lookups = rows('lookupmapping', (row) => sameId(row.columnmappingid, column.columnmappingid))
        .map(
          (row) =>
            `<LookupMap${idAttr('LookupMappingId', row.lookupmappingid)}>${xmlText('LookupType', row.lookupsourcecode === 0 ? 'Source' : 'System')}${xmlText('LookupEntityName', row.lookupentityname)}${xmlText('LookupAttributeName', row.lookupattributename)}${xmlText('ProcessCode', codeText(row.processcode))}</LookupMap>`,
        )
        .join('');
      return `<AttributeMap${idAttr('ColumnMappingId', column.columnmappingid)}>${xmlText('SourceAttributeName', column.sourceattributename)}${xmlText('TargetAttributeName', column.targetattributename)}${xmlText('ProcessCode', codeText(column.processcode))}<PicklistMaps>${picklists}</PicklistMaps><LookupMaps>${lookups}</LookupMaps></AttributeMap>`;
    };
    const xml = `<Map Name="${xmlEscapeAttribute(map.name ?? '')}" Source="${xmlEscapeAttribute(map.source ?? '')}"${idAttr('ImportMapId', map.importmapid)}>${xmlText('Description', map.description)}${xmlText('EntitiesPerFile', map.entitiesperfile ?? 1)}<EntityMaps>${entities
      .map((entity) => {
        const columns = rows(
          'columnmapping',
          (row) =>
            sameId(row.importmapid, map.importmapid) &&
            row.sourceentityname === entity.sourceentityname &&
            row.targetentityname === entity.targetentityname,
        );
        const owners = rows('ownermapping', (row) => sameId(row.importmapid, map.importmapid))
          .map(
            (row) =>
              `<OwnerMap${idAttr('OwnerMappingId', row.ownermappingid)}>${xmlText('SourceSystemUserName', row.sourcesystemusername)}${xmlText('TargetSystemUserId', row.targetsystemuserid)}${xmlText('ProcessCode', codeText(row.processcode))}</OwnerMap>`,
          )
          .join('');
        return `<EntityMap SourceEntityName="${xmlEscapeAttribute(entity.sourceentityname ?? '')}" TargetEntityName="${xmlEscapeAttribute(entity.targetentityname ?? '')}" ProcessCode="${codeText(entity.processcode)}" Dedupe="${Boolean(entity.dedupe)}"${idAttr('ImportEntityMappingId', entity.importentitymappingid)}><AttributeMaps>${columns.map(attributeXml).join('')}</AttributeMaps><OwnerMaps>${owners}</OwnerMaps></EntityMap>`;
      })
      .join('')}</EntityMaps></Map>`;
    return reply(c, 'ExportMappingsImportMap', { MappingsXml: xml });
  };
}

function installImportMessages(api) {
  const register = (spec) => api.registry.register({ binding: 'unbound', ...spec });
  register({
    name: 'ImportMappingsImportMap',
    kind: 'action',
    signature: {
      params: [
        ['MappingsXml', 'Edm.String'],
        ['ReplaceIds', 'Edm.Boolean'],
      ],
      returns: 'mscrm.importmap',
    },
    handle: importMappings(api),
  });
  register({
    name: 'ExportMappingsImportMap',
    kind: 'action',
    binding: 'entity',
    entity: 'importmap',
    signature: { params: [['ExportIds', 'Edm.Boolean']], response: [['MappingsXml', 'Edm.String']] },
    handle: exportMappings(api),
  });
  register({
    name: 'AutoMapEntity',
    kind: 'action',
    signature: { params: [['EntityMapId', 'Edm.Guid']] },
    handle: async (c) => {
      // Mapping is customization metadata, so the customization privilege gate applies; the native AutoMapEntity
      // privilege is not documented.
      requireMetadataPrivilege(api, c, 'prvWriteEntity', 'entitymap');
      const id = argsOf(c).EntityMapId,
        map = (api.store.state.tables.entitymap ?? []).find((row) => sameId(row.entitymapid, id));
      if (!map)
        throw new DataError(`entitymap With Id = ${id} Does Not Exist`, 404, 'NotFound', { innerCode: '0x80040217' });
      const source = api.store.resolveMapping(map.sourceentityname),
        target = api.store.resolveMapping(map.targetentityname);
      await api.change(() =>
        api.store.transact(
          () => {
            const rows = (api.store.state.tables.attributemap ??= []);
            for (let i = rows.length - 1; i >= 0; i--)
              if (sameId(rows[i].entitymapid, map.entitymapid)) api.store.removeRow('attributemap', rows, i);
            const targets = columnsOf(api, target);
            for (const [name, definition] of Object.entries(columnsOf(api, source)))
              if (
                name !== source.idColumn &&
                name !== target.idColumn &&
                targets[name]?.dataverseType === definition.dataverseType
              )
                api.store.insertRow('attributemap', rows, {
                  attributemapid: randomUUID(),
                  entitymapid: map.entitymapid,
                  sourceattributename: name,
                  targetattributename: name,
                });
          },
          { isolated: true },
        ),
      );
      return { status: 204 };
    },
  });
  register({
    name: 'GetHeaderColumnsImportFile',
    kind: 'function',
    binding: 'entity',
    entity: 'importfile',
    signature: { response: [['Columns', 'Collection(Edm.String)']] },
    handle: (c) =>
      reply(c, 'GetHeaderColumnsImportFile', {
        Columns: parsedRows(rowById(api, c, 'importfile', c.target.id)).columns,
      }),
  });
  register({
    name: 'GetDistinctValuesImportFile',
    kind: 'function',
    binding: 'entity',
    entity: 'importfile',
    // The page arguments are read before the row (recorded native GetDistinctValuesImportFile.importfile.absent).
    acceptsTargetReference: true,
    signature: {
      params: [
        ['columnNumber', 'Edm.Int32'],
        ['pageNumber', 'Edm.Int32'],
        ['recordsPerPage', 'Edm.Int32'],
      ],
      response: [['Values', 'Collection(Edm.String)']],
    },
    handle: (c) => {
      const args = argsOf(c);
      if (['columnNumber', 'pageNumber', 'recordsPerPage'].some((name) => !isAtLeastOne(args[name])))
        throw invalid('Invalid argument.');
      const parsed = parsedRows(rowById(api, c, 'importfile', c.target.id)),
        column = Number(args.columnNumber);
      if (!Number.isInteger(column) || column < 1 || column > parsed.columns.length)
        throw invalid('columnNumber is outside the parsed columns.');
      return reply(c, 'GetDistinctValuesImportFile', {
        Values: pageRows(
          [...new Set(parsed.rows.map((row) => row[column - 1] ?? ''))],
          args.pageNumber,
          args.recordsPerPage,
        ),
      });
    },
  });
  register({
    name: 'RetrieveParsedDataImportFile',
    kind: 'function',
    csdl: `<ComplexType Name="StringCollection"><Property Name="Items" Type="Collection(Edm.String)" Nullable="false" /></ComplexType><ComplexType Name="RetrieveParsedDataImportFileResponse"><Property Name="Values" Type="Collection(mscrm.StringCollection)" /></ComplexType><Function Name="RetrieveParsedDataImportFile"><Parameter Name="ImportFileId" Type="Edm.Guid" Nullable="false" /><Parameter Name="PagingInfo" Type="mscrm.PagingInfo" /><ReturnType Type="mscrm.RetrieveParsedDataImportFileResponse" Nullable="false" /></Function>`,
    handle: (c) => {
      const args = argsOf(c),
        rows = parsedRows(rowById(api, c, 'importfile', args.ImportFileId)).rows;
      return reply(c, 'RetrieveParsedDataImportFile', {
        Values: pageRows(rows, args.PagingInfo?.PageNumber, args.PagingInfo?.Count).map((Items) => ({ Items })),
      });
    },
  });
}

function installRetentionMessages(api) {
  // These actions are documented as executed only by Dataverse, so they are registered as internal messages.
  const params = {
    BulkRetain: [
      ['EntityName', 'Edm.String'],
      ['FetchXml', 'Edm.String'],
      ['PageSize', 'Edm.Int32'],
      ['OperationId', 'Edm.Guid'],
      ['PagingCookie', 'Edm.String'],
    ],
    Retain: [
      ['Target', 'mscrm.crmbaseentity'],
      ['OperationId', 'Edm.Guid'],
    ],
    RollbackRetain: [
      ['Target', 'mscrm.crmbaseentity'],
      ['OperationId', 'Edm.Guid'],
    ],
    PurgeRetainedContent: [
      ['EntityName', 'Edm.String'],
      ['PageSize', 'Edm.Int32'],
      ['OperationId', 'Edm.Guid'],
      ['IsMVPCalculatedFromRelatedEntities', 'Edm.Boolean'],
      ['MaxVersionToPurge', 'Edm.Int64'],
    ],
    ValidateRetentionConfig: [
      ['Target', 'mscrm.crmbaseentity'],
      ['EntityName', 'Edm.String'],
      ['FetchXml', 'Edm.String'],
      ['RetentionConfigId', 'Edm.Guid'],
    ],
  };
  const responseOf = (name) => {
    if (name === 'ValidateRetentionConfig')
      return [
        ['IsValidationSuccessful', 'Edm.Boolean'],
        ['ErrorMessage', 'Edm.String'],
      ];
    if (name === 'BulkRetain')
      return [
        ['PagingCookie', 'Edm.String'],
        ['MaxMarkedVersion', 'Edm.Int64'],
        ['HasMoreRecords', 'Edm.Boolean'],
        ['FailedRecords', 'Edm.Int32'],
        ['EntityCountCollection', 'mscrm.EntityRecordCountCollection'],
      ];
    return [
      ...(name === 'PurgeRetainedContent' ? [['HasMoreRecords', 'Edm.Boolean']] : []),
      ['EntityCountCollection', 'mscrm.EntityRecordCountCollection'],
    ];
  };
  // ValidateRetentionConfig runs under the table its FetchXML (or Target) names; with none, no processor takes it.
  const validateRetention = async (c) => {
    const fetchTable = /<entity\s+name\s*=\s*["']([^"']+)["']/i.exec(String(c.body?.FetchXml ?? ''))?.[1];
    const targetTable = String(c.body?.Target?.['@odata.type'] ?? '').replace(/^#?Microsoft\.Dynamics\.CRM\./, '');
    const table = fetchTable ?? (targetTable || 'none');
    if (table === 'none') throw unsupportedTable('ValidateRetentionConfig', table);
    api.store.resolveMapping(table);
    return { IsValidationSuccessful: true, ErrorMessage: null };
  };
  for (const [name, values] of Object.entries(params))
    registerInternalMessage(api, {
      name,
      kind: 'action',
      binding: 'unbound',
      ...(name === 'ValidateRetentionConfig' ? { handle: validateRetention } : {}),
      signature: {
        params: values,
        response: responseOf(name),
      },
    });
  api.registry.register({
    name: 'ExportRetainedData',
    kind: 'action',
    binding: 'unbound',
    signature: {
      params: [
        ['LayoutXml', 'Edm.String'],
        ['FetchXml', 'Edm.String'],
      ],
      response: [['ExportedExcelId', 'Edm.Guid']],
    },
    handle: async (c) => {
      const input = argsOf(c),
        parsed = parseXmlDocument(String(input.FetchXml ?? ''), { root: 'fetch' });
      const logical = childNodes(parsed, 'entity')[0]?.attrs.name;
      if (!logical) throw invalid('FetchXml requires an entity.');
      assertRetainedExport(api.store, parsed);
      authorize(api, c, logical, 'read');
      const xml = String(input.FetchXml);
      // Column security as on every FetchXML read: a masked operand answers 0x80041155 and the workbook carries what the caller
      // receives (hidden columns null through datasourceRows, masked columns masked).
      const secured = api.store.recordPipeline?.secureInternal?.(c, logical, { fetchXml: xml }) ?? {};
      const view = { unmask: false, single: false };
      const result = api.store.fetchXml(xml, c.identity, secured);
      const entities = result.entities ?? [];
      const rows = api.fieldSecurity?.maskAll?.(c.user, logical, entities, { view }) ?? entities;
      const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
      const cell = (text) => `<Cell><Data ss:Type="String">${xmlEscapeAttribute(text)}</Data></Cell>`;
      const headerRow = `<Row>${columns.map((name) => cell(name)).join('')}</Row>`;
      const dataRows = rows
        .map((row) => `<Row>${columns.map((name) => cell(String(row[name]?.value ?? row[name] ?? ''))).join('')}</Row>`)
        .join('');
      const workbook = `<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Retained data"><Table>${headerRow}${dataRows}</Table></Worksheet></Workbook>`;
      authorize(api, c, 'retaineddataexcel', 'create');
      const id = randomUUID();
      await api.change(() =>
        api.store.transact(
          () => {
            api.store.state.tables.retaineddataexcel ??= [];
            api.store.insertRow('retaineddataexcel', api.store.state.tables.retaineddataexcel, {
              retaineddataexcelid: id,
              name: 'Retained data',
            });
            // excelcontent is a file column: the row holds the file's id. The file name is a guess.
            return api.records.fileContentSyncInternal(
              { ...c, authorized: true },
              {
                operation: 'upload',
                entity: 'retaineddataexcel',
                id,
                column: 'excelcontent',
                fileName: 'Retained data.xls',
                contentType: 'application/vnd.ms-excel',
                bytes: Buffer.from(workbook),
              },
            );
          },
          { isolated: true },
        ),
      );
      return reply(c, 'ExportRetainedData', { ExportedExcelId: id });
    },
  });
}

export function install(api) {
  const { store, registry } = api;
  // DataStore's Dataverse-only delete collector includes cascaded rows, children first and root last.
  bindOrganizationHook(api, 'recycleDeleted', (entries, identity) => {
    const root = entries.at(-1);
    if (root && eligible(store.resolveMapping(root.logicalName)) && recycleBinEnabled(store, root.logicalName))
      writeReference(store, entries, identity);
  });
  bindOrganizationHook(api, 'datasourceRows', (source, logical, identity, context = {}) => {
    // Retained queries read one table; joins and aggregate functions are unsupported natively.
    // The Dataverse-only fourth argument comes from the planned query, so ordinary portal fetches are untouched.
    if (source === 'retained' && (context.plan?.aggregate || context.plan?.links?.length))
      throw invalid('Retained data queries support one table only; joins and aggregate functions are not supported.');
    let rows = [];
    if (source === 'bin') rows = binRows(store, logical);
    else if (source === 'retained') rows = retainedRows(store, logical);
    const target = api.principals.byId(identity?.systemUserId ?? identity?.id),
      caller = api.principals.byId(identity?.dataverse?.callerId);
    if (!target) return [];
    const user =
      caller && caller.systemuserid !== target.systemuserid
        ? api.principals.effectivePrincipal(caller, target)
        : target;
    const filter = api.principals.readFilter({ user, entity: logical });
    const visible = filter ? rows.filter(filter) : rows;
    return api.fieldSecurity?.maskAll?.(user, logical, visible) ?? visible;
  });
  registry.register({
    name: 'GetEntitiesEligibleForRecycleBin',
    kind: 'action',
    binding: 'unbound',
    signature: { response: [['Result', 'Edm.String']] },
    handle: (c) => {
      // Recorded native GetEntitiesEligibleForRecycleBin.empty: an organization without an active recycle bin refuses.
      if (
        !(store.state.tables.recyclebinconfig ?? []).some(
          (r) => Number(r.statecode) === 0 && r.isreadyforrecyclebin === true,
        )
      )
        throw new DataError(
          "This operation couldn't be completed because this feature isn't enabled for your organization.",
          400,
          'InvalidRequest',
          { innerCode: '0x80061113' },
        );
      return reply(c, 'GetEntitiesEligibleForRecycleBin', {
        Result: JSON.stringify(
          Object.entries(store.state.mappings)
            .filter(([name, mapping]) => eligible({ logicalName: name, ...mapping }))
            .map(([name]) => name)
            .sort(/* NOSONAR: preserve default string coercion */),
        ),
      });
    },
  });
  installImportMessages(api);
  installRetentionMessages(api);

  registry.register({ name: 'Restore', kind: 'action', binding: 'unbound', handle: restore(api) });
  registry.register({ name: 'EmptyRecycleBin', kind: 'action', binding: 'unbound', handle: emptyRecycleBin(api) });
  registry.register({
    name: 'ParseImport',
    kind: 'action',
    binding: 'entity',
    entity: 'import',
    signature: { returns: 'mscrm.asyncoperation' },
    handle: asImportAction(api, 'ParseImport', OPERATION.importFileParse, ({ files }) => parseWork(api)({ files })),
  });
  registry.register({
    name: 'TransformImport',
    kind: 'action',
    binding: 'unbound',
    signature: { params: [['ImportId', 'Edm.Guid']], returns: 'mscrm.asyncoperation' },
    handle: asImportAction(api, 'TransformImport', OPERATION.import, ({ files }) => transformWork(api)({ files })),
  });
  registry.register({
    name: 'ImportRecordsImport',
    kind: 'action',
    binding: 'entity',
    entity: 'import',
    signature: { returns: 'mscrm.asyncoperation' },
    handle: asImportAction(api, 'ImportRecordsImport', OPERATION.import, ({ c, files }) =>
      importWork(api, c)({ files }),
    ),
  });
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
function describe() {
  return {
    name: 'dataverse-data-messages',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    reason: 'Recycle bin (delete hook, Restore, EmptyRecycleBin) and the classic import job run against the store.',
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-data-messages', install, describe };
