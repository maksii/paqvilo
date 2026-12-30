import { materializeRecordSource, projectRecordSource, recordSourceOf } from './record-sources.mjs';
import { tableColumnDefaults } from './solution-fields.mjs';

const isoSecond = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
/**
 * Rows a data pack or preset seeds bypass the create pipeline; give them what Dataverse sets on
 * create: `createdon`/`modifiedon` (the seeding time) on tables that export them, the column
 * default of omitted Yes/No and choice columns (AppDefaultValue), a state with its default status
 * reason, and autonumber values ({SEQNUM:n} from seed 1000 in row order; `sequences` receives the
 * next value per `table.column`, the DataStore's autoNumberSequences). A store gives its own `stamp`. Explicit values
 * (including null) are kept. Returns new row arrays.
 */
function seedRecordDefaults(
  tables,
  schema,
  { now = Date.now(), stamp = isoSecond(now), sequences = {}, owned = false } = {},
) {
  if (!schema?.tables || !tables) return tables;
  const out = {};
  for (const [name, rows] of Object.entries(tables)) {
    const attributes = schema.tables[name]?.attributes;
    if (!attributes || (!Array.isArray(rows) && !recordSourceOf(rows))) {
      out[name] = rows;
      continue;
    }
    const defaults = Object.entries(tableColumnDefaults(attributes));
    // Historical seed rows get deterministic sequence numbers only; random/time components are assigned on create.
    const autonumbers = Object.values(attributes).filter(
      (a) =>
        /\{SEQNUM:\d+\}/.test(a.autoNumberFormat ?? '') && !/\{(?:RANDSTRING|DATETIMEUTC):/.test(a.autoNumberFormat),
    );
    const states = attributes.statecode?.optionSet?.states ?? [];
    if (
      owned &&
      !defaults.length &&
      !autonumbers.length &&
      !states.length &&
      !attributes.createdon &&
      !attributes.modifiedon
    ) {
      out[name] = rows;
      continue;
    }
    // A stream stays one, so that its rows are read once. The numbers of the sequences are due when this returns.
    const seeded = recordSourceOf(rows) && !autonumbers.length ? projectRecordSource : materializeRecordSource;
    out[name] = seeded(rows, (row) =>
      seedRecordDefaultRow(row, { owned, defaults, states, attributes, autonumbers, name, sequences, stamp }),
    );
  }
  return out;
}

function seedRecordDefaultRow(row, { owned, defaults, states, attributes, autonumbers, name, sequences, stamp }) {
  if (!row || typeof row !== 'object') return row;
  let next = owned ? row : { ...row };
  next = applySeedColumnDefaults(next, row, defaults);
  next = applySeedStateDefaults(next, row, states, attributes);
  next = applySeedAutonumbers(next, row, autonumbers, name, sequences);
  next = applySeedTimestampDefaults(next, row, attributes, stamp);
  return next;
}

function assignSeedValue(current, original, key, value) {
  if (current === original) current = { ...original };
  current[key] = value;
  return current;
}

function applySeedColumnDefaults(next, original, defaults) {
  for (const [column, value] of defaults)
    if (!Object.hasOwn(next, column)) next = assignSeedValue(next, original, column, value);
  return next;
}

function applySeedStateDefaults(next, original, states, attributes) {
  if (states.length && !Object.hasOwn(next, 'statecode')) next = assignSeedValue(next, original, 'statecode', 0);
  const statusOf = (state) => states.find((entry) => entry.value === Number(state))?.defaultStatus;
  if (
    states.length &&
    attributes.statuscode &&
    !Object.hasOwn(next, 'statuscode') &&
    statusOf(next.statecode) !== undefined
  )
    next = assignSeedValue(next, original, 'statuscode', statusOf(next.statecode));
  return next;
}

function applySeedAutonumbers(next, original, autonumbers, name, sequences) {
  for (const attribute of autonumbers) {
    if (next[attribute.name] != null && next[attribute.name] !== '') continue;
    const key = `${name}.${attribute.name}`;
    const value = Number(sequences[key] ?? 1000);
    sequences[key] = value + 1;
    next = assignSeedValue(
      next,
      original,
      attribute.name,
      attribute.autoNumberFormat.replace(/\{SEQNUM:(\d+)\}/g, (_all, width) =>
        String(value).padStart(Number(width), '0'),
      ),
    );
  }
  return next;
}

function applySeedTimestampDefaults(next, original, attributes, stamp) {
  if (attributes.createdon && !Object.hasOwn(next, 'createdon'))
    next = assignSeedValue(next, original, 'createdon', stamp);
  if (attributes.modifiedon && !Object.hasOwn(next, 'modifiedon'))
    next = assignSeedValue(next, original, 'modifiedon', next.createdon ?? stamp);
  return next;
}

/** A preset body with seeded tables; autonumber counters continue in its settings. */
export function seedPresetBody(body, schema, options = {}) {
  if (!body?.tables || !schema?.tables) return body;
  const sequences = { ...body.settings?.autoNumberSequences };
  const tables = seedRecordDefaults(body.tables, schema, { ...options, sequences });
  return {
    ...body,
    tables,
    ...(Object.keys(sequences).length ? { settings: { ...body.settings, autoNumberSequences: sequences } } : {}),
  };
}
