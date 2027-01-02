// Compares the dataset files of the setting `hostedData` with the captured rows of the hosted environment (rows are found by
// their ID), and writes the files again from the capture. Portal records go through compare-hosted instead: a site takes
// them from its source, so only a correction can add one.
import { isDeepStrictEqual } from 'node:util';
import { plural } from '../../lense/findings.mjs';
import { contentVersion, fileFingerprint, readDatasetFile } from './dataset-file.mjs';
import { guidKey } from './dataverse-values.mjs';
import { ROWS, assertOwnWebsite, readCapture } from './hosted-capture-store.mjs';
import { toolkitVersion } from './runtime-identity.mjs';

const DAY_MS = 86_400_000;
const WRITER = 'paqvilo mirage compare-data';
const CODES = {
  differs: 'HOSTED_VALUE_DIFFERS',
  'local-only': 'HOSTED_RECORD_MISSING',
  'hosted-only': 'HOSTED_RECORD_ONLY_HOSTED',
};
const TEXTS = {
  'local-only': 'the hosted environment has no such row',
  'hosted-only': 'the dataset has no such row',
};
const SHOWN = 80;

/** A value as a report shows it: short ones as JSON, others by their length. */
export function valueText(value) {
  if (value === undefined) return 'without this column';
  const text = JSON.stringify(value?.logical_name ? (value.name ?? value.id) : value);
  return text.length > SHOWN ? `a text of ${text.length - 2} characters` : text;
}

export const dataRowTitle = ({ table, id, name, column }) =>
  [table, name ?? id, column].filter((part) => part !== undefined).join(' ');
export const dataRowText = ({ result, local, hosted }) =>
  TEXTS[result] ?? `dataset ${valueText(local)}, hosted ${valueText(hosted)}`;

const keyed = (rows, idColumn) => new Map(rows.map((row) => [guidKey(row[idColumn]) ?? String(row[idColumn]), row]));

/** The rows of one table that differ, and how many values or rows are equal. */
function comparedTable(table, { idColumn, nameColumn, declared, rows, withheld }, localRows) {
  const local = keyed(localRows, idColumn);
  const hosted = keyed(rows, idColumn);
  const hidden = new Map(withheld.map(({ id, columns }) => [id, columns]));
  const differences = [];
  let equal = 0;
  for (const id of [...new Set([...local.keys(), ...hosted.keys()])].toSorted((a, b) => (a < b ? -1 : 1))) {
    const [here, there] = [local.get(id), hosted.get(id)];
    const place = { table, id, name: (there ?? here)[nameColumn] ?? null };
    if (!here || !there) {
      differences.push({ ...place, result: here ? 'local-only' : 'hosted-only' });
      continue;
    }
    for (const column of declared.columns) {
      if (column === idColumn || hidden.get(id)?.includes(column)) continue;
      // A row without a column takes the value of another dataset, and a null does not: they differ.
      const [value, other] = [here[column], there[column]];
      if (isDeepStrictEqual(value, other)) equal++;
      else differences.push({ ...place, column, result: 'differs', local: value, hosted: other });
    }
  }
  return { differences, equal };
}

/** Why the captured rows of a table cannot be compared, or null. */
function unreadable({ captured, why, declared, localRows }) {
  if (why) return why;
  if (!captured || !isDeepStrictEqual(captured.declared, declared))
    return 'its declaration changed after the capture: run capture-data again';
  // Dataverse gives an empty list also to a person who may not read the rows.
  return captured.rows.length || !localRows.length
    ? null
    : 'no row was read: none exists, or the person may not read them';
}

function readLocal(id, file) {
  try {
    return readDatasetFile({ id, file }).slice;
  } catch (error) {
    if (error.cause?.code === 'ENOENT') return null;
    throw error;
  }
}

function comparedDataset(id, { file, tables }, capture) {
  const local = readLocal(id, file);
  const findings = [];
  const rows = [];
  const notCompared = [];
  let equal = 0;
  const finding = (code, severity, key, message) => findings.push({ severity, code, key, dataset: id, message });
  const isCaptured = Boolean(capture.datasets[id]);
  if (!isCaptured) {
    finding('HOSTED_CAPTURE_MISSING', 'error', id, `The capture has no dataset ${id}: run capture-data again.`);
    notCompared.push(...Object.keys(tables));
  }
  for (const [table, declared] of isCaptured ? Object.entries(tables) : []) {
    const captured = capture.datasets[id]?.[table];
    const localRows = local?.tables?.[table] ?? [];
    const why = unreadable({ captured, why: capture.notReadable[id]?.[table], declared, localRows });
    if (why) {
      notCompared.push(table);
      finding('HOSTED_VALUE_NOT_READABLE', 'warning', table, `${table}: not compared: ${why}.`);
      continue;
    }
    const compared = comparedTable(table, captured, localRows);
    rows.push(...compared.differences);
    equal += compared.equal;
    for (const { id: row, columns } of captured.withheld)
      finding(
        'HOSTED_VALUE_WITHHELD',
        'info',
        `${table} ${row}`,
        `${table} ${row}: ${columns.join(', ')} not taken: looks like a secret, by its text or by the name of its row or table.`,
      );
  }
  for (const row of rows)
    finding(CODES[row.result], 'warning', dataRowTitle(row), `${dataRowTitle(row)}: ${dataRowText(row)}.`);
  const count = (result) => rows.filter((row) => row.result === result).length;
  const counts = {
    equal,
    differs: count('differs'),
    localOnly: count('local-only'),
    hostedOnly: count('hosted-only'),
  };
  const captured = notCompared.length < Object.keys(tables).length;
  return { dataset: id, file, written: local !== null, captured, notCompared, counts, rows, findings };
}

/**
 * The declared datasets against the capture of the environment: `{ capture, datasets, findings }`, where `capture` is null
 * when none was taken. `portal` is the origin of its portal and `websiteId` the ID of the website that the export states,
 * or empty text.
 */
export function compareData(
  { hostedData, stateDir, site, environment, portal, websiteId },
  { maxAge, now = Date.now() },
) {
  const declared = Object.entries(hostedData).filter(([, { file }]) => file);
  if (!declared.length) return { capture: null, datasets: [], findings: [] };
  const capture = readCapture(stateDir, { site, environment, portal }, ROWS);
  const problem = (code, message) => ({ severity: 'error', code, key: environment, message });
  if (!capture)
    return {
      capture: null,
      datasets: [],
      findings: [
        problem(
          'HOSTED_CAPTURE_MISSING',
          `The rows of ${environment} were never captured. Run paqvilo mirage capture-data --site ${site} --env ${environment}.`,
        ),
      ],
    };
  assertOwnWebsite(capture, websiteId, ROWS);
  const days = Math.max(0, Math.floor((now - Date.parse(capture.capturedAt)) / DAY_MS));
  const stale = now - Date.parse(capture.capturedAt) > maxAge * DAY_MS;
  const datasets = declared.map(([id, entry]) => comparedDataset(id, entry, capture));
  const findings = datasets.flatMap((dataset) => dataset.findings);
  if (stale)
    findings.unshift(
      problem(
        'HOSTED_CAPTURE_STALE',
        `The captured rows of ${environment} are ${plural(days, 'day')} old, more than ${maxAge} allowed. Take them again.`,
      ),
    );
  return { capture: { ...capture, age: `${plural(days, 'day')} old`, stale }, datasets, findings };
}

/**
 * The dataset that the capture gives. A table that could not be read keeps what the file has, and so does the whole file
 * when nothing of the dataset was captured, also a table that is no longer declared.
 */
function datasetBody({ tables }, { dataset, captured, notCompared }, capture, local) {
  if (!captured)
    return {
      about: local?.provenance.tables ?? {},
      mappings: local?.mappings ?? {},
      tables: local?.tables ?? {},
    };
  const skipped = new Set(notCompared);
  const body = { about: {}, mappings: {}, tables: {} };
  for (const [table, { columns, filter }] of Object.entries(tables)) {
    if (skipped.has(table)) {
      if (!local?.tables?.[table]) continue;
      body.about[table] = local.provenance?.tables?.[table];
      body.mappings[table] = local.mappings?.[table];
      body.tables[table] = local.tables[table];
      continue;
    }
    const { entitySet, idColumn, nameColumn, rows, withheld } = capture.datasets[dataset][table];
    body.about[table] = {
      columns,
      ...(filter ? { filter } : {}),
      rows: rows.length,
      ...(withheld.length ? { withheld: withheld.length } : {}),
    };
    body.mappings[table] = { entitySet, idColumn, ...(nameColumn ? { nameColumn } : {}) };
    body.tables[table] = rows;
  }
  return body;
}

/** The lookups of a dataset to rows that it does not hold, as `table.column -> target` with their number. */
function openLookups({ mappings, tables }) {
  const held = new Map(Object.entries(tables).map(([table, rows]) => [table, keyed(rows, mappings[table].idColumn)]));
  const open = new Map();
  for (const [table, rows] of Object.entries(tables))
    for (const row of rows)
      for (const [column, value] of Object.entries(row)) {
        if (!value?.logical_name || held.get(value.logical_name)?.has(value.id)) continue;
        const place = `${table}.${column} -> ${value.logical_name}`;
        open.set(place, (open.get(place) ?? 0) + 1);
      }
  return [...open].map(([place, count]) => ({ place, count }));
}

function refuseEdited(file, local) {
  const { generatedBy, fingerprint } = local.provenance ?? {};
  if (generatedBy === WRITER && fingerprint === fileFingerprint(local)) return;
  throw Object.assign(
    new Error(
      `${file} was written or changed by hand, and a draft would replace that. Keep your own rows in another dataset or a data pack, delete the file, then draft again.`,
    ),
    { code: 'edited_dataset' },
  );
}

/**
 * The file of each compared dataset from the capture, with its `text`, which is null when the file says the same already:
 * the time in its header is that of the capture that changed it last. `notCompared` are the tables that the capture does not
 * give, `captured` tells whether it gives any, and `exists` whether the file was there. A file that was edited refuses all of them. The
 * caller writes them.
 */
export async function draftDatasets({ hostedData, site, environment }, { capture, datasets }, { checkOutput }) {
  if (capture.stale)
    throw Object.assign(
      new Error(`No draft: the captured rows are ${capture.age}. Take them again, or raise --max-age.`),
      { code: 'stale_capture' },
    );
  const drafts = [];
  for (const result of datasets) {
    const { dataset, file } = result;
    await checkOutput(file);
    const local = readLocal(dataset, file);
    if (local) refuseEdited(file, local);
    const { about, mappings, tables } = datasetBody(hostedData[dataset], result, capture, local);
    const same =
      local !== null &&
      isDeepStrictEqual([about, mappings, tables], [local.provenance.tables, local.mappings, local.tables]);
    const provenance = {
      generatedBy: WRITER,
      toolkit: toolkitVersion(),
      site,
      environment,
      capturedAt: capture.capturedAt,
      version: contentVersion({ mappings, tables }),
      tables: about,
    };
    const fingerprint = fileFingerprint({ provenance, mappings, tables });
    const written = !same && Object.keys(tables).length > 0;
    drafts.push({
      dataset,
      file,
      written,
      exists: local !== null,
      captured: result.captured,
      notCompared: result.notCompared,
      rows: Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, rows.length])),
      openLookups: openLookups({ mappings, tables }),
      text: written
        ? JSON.stringify({ provenance: { ...provenance, fingerprint }, mappings, tables }, null, 2) + '\n'
        : null,
    });
  }
  return drafts;
}

/** The differences as entries of the report for an owner (hosted-owner-report.mjs). */
export const reportEntries = ({ capture, datasets }, { environment, relative }) =>
  datasets.map(({ dataset, file, rows }) => ({
    profile: `dataset ${dataset}`,
    environment,
    capturedAt: capture.capturedAt,
    stale: capture.stale,
    items: rows.map((row) => ({
      name: dataRowTitle(row),
      kind: row.table,
      recordId: row.id,
      change: `${dataRowText(row)[0].toUpperCase()}${dataRowText(row).slice(1)}. Decide which side is right.`,
      file: relative(file),
      now: row.result === 'differs' ? { text: valueText(row.local) } : null,
      hosted: row.result === 'differs' ? { text: valueText(row.hosted) } : null,
    })),
  }));

/** Whether a declaration of `hostedData` names this portal record. */
export function selectsRecord(hostedData, { kind, key, label }) {
  const name = String(label ?? key).toLowerCase();
  return Object.values(hostedData).some(({ records }) =>
    (records[kind] ?? []).some((wanted) =>
      wanted.endsWith('*') ? name.startsWith(wanted.slice(0, -1).toLowerCase()) : name === wanted.toLowerCase(),
    ),
  );
}
