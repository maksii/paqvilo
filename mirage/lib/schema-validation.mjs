// A partial export gives some field constraints but cannot rule out other columns or choices.
// Complete tables also check column names and option sets. Data packs check
// their presets against a field index derived from solution XML
// (schemaFieldIndex); a dataset that is merged, its rows against the mapping
// metadata of the state (fieldIndexFromMappings).
import {
  activeAlternateKeys,
  alternateKeyAttributes,
  alternateKeyKinds,
  alternateKeyOf,
  alternateKeyValues,
} from './alternate-key-values.mjs';
import { fieldKind, guidKey } from './dataverse-values.mjs';
import { compareNumeric, isExactNumeric } from './exact-numeric.mjs';
import { platformValueKind } from './platform-columns.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { coerceValue, withColumnLimits } from './record-value-coercion.mjs';
import { referenceTable, scalar } from './record-values.mjs';
import { requiredArgument } from './required-argument.mjs';
import { tableFields } from './solution-fields.mjs';

/** The facts an index holds. One that was saved with others is refused: it would skip checks without a word. */
const INDEX_VERSION = 1;

const OPTION_TYPES = new Set(['picklist', 'multiselectpicklist', 'state', 'status']);

/** Compact index entry for one field: null, or [[value, label], ...] for option columns. */
function fieldEntry(definition) {
  if (definition.optionSetOpen === true) return null;
  if (!OPTION_TYPES.has(definition.dataverseType)) return null;
  return (definition.options ?? []).map((option) => [option.value, option.label]);
}

function indexTable(definitions, schemaComplete) {
  const constraints = {};
  const fields = Object.fromEntries(
    Object.entries(definitions).map(([field, definition]) => {
      const { targets, maxLength } = definition;
      if (targets?.length) constraints[field] = { targets: [...targets] };
      else if (Number(maxLength) > 0) constraints[field] = { maxLength: Number(maxLength) };
      return [field, schemaComplete ? fieldEntry(definition) : null];
    }),
  );
  return { schemaComplete, fields, ...(Object.keys(constraints).length ? { constraints } : {}) };
}

/** What a stored value of the column is checked by: its type, decimals, range and the state of each status reason. */
function columnFacts(definition) {
  const kind = fieldKind(definition);
  if (!kind) return null;
  const { precision, precisionSource, minValue, maxValue } = withColumnLimits(definition);
  // A plain number column with options is a choice (fieldKind).
  const dataverseType = definition.dataverseType ?? definition.type;
  const facts = { dataverseType: fieldKind({ dataverseType }) === kind ? dataverseType : 'picklist' };
  // PrecisionSource 1 and 2 take the decimals from the organization or the row's currency, which no index knows.
  if (Number.isInteger(precision) && !(kind === 'money' && [1, 2].includes(Number(precisionSource))))
    facts.precision = precision;
  if (minValue != null) facts.minValue = minValue;
  if (maxValue != null) facts.maxValue = maxValue;
  const states = (definition.statuses ?? definition.options ?? []).filter((option) => option?.state != null);
  if (states.length) facts.states = states.map(({ value, state }) => [Number(value), Number(state)]);
  return facts;
}

// The index of one table. A fact that the export does not declare is left out, and its check is skipped.
function indexTableFacts(definitions, schemaComplete, { table, idColumn, alternateKeys }) {
  const columns = {},
    platformValues = {};
  for (const [field, definition] of Object.entries(definitions)) {
    const kind = platformValueKind(definition);
    if (kind) platformValues[field] = kind;
    const facts = columnFacts(definition);
    if (facts) columns[field] = facts;
  }
  const keys = activeAlternateKeys({ alternateKeys })
    .map((key) => ({ name: key.name, attributes: [...alternateKeyAttributes(key)] }))
    .filter(({ attributes }) => attributes.length);
  return {
    ...indexTable(definitions, schemaComplete),
    ...(idColumn && idColumn !== `${table}id` ? { idColumn } : {}),
    ...(Object.keys(columns).length ? { columns } : {}),
    ...(Object.keys(platformValues).length ? { platformValues } : {}),
    ...(keys.length ? { keys } : {}),
  };
}

/** Index of declared fields from a raw solution schema (importSolutionData().schema). */
export function schemaFieldIndex(schema, tableNames) {
  const tables = {};
  for (const name of [...new Set(tableNames)].sort((a, b) => (a < b ? -1 : Number(a > b)))) {
    const table = Object.hasOwn(schema.tables, name) ? schema.tables[name] : undefined;
    if (!table?.attributes) continue;
    const fields = tableFields(schema, name, { provenance: false });
    const kinds = Object.entries(fields).map(([field, definition]) => {
      // Without provenance a field has no source type.
      const sourceType = table.attributes[field]?.sourceType;
      return [field, sourceType ? { ...definition, sourceType } : definition];
    });
    tables[name] = indexTableFacts(
      Object.fromEntries(kinds.toSorted(([a], [b]) => (a < b ? -1 : Number(a > b)))),
      table.schemaComplete === true,
      { table: name, idColumn: table.primaryIdAttribute, alternateKeys: Object.values(table.keys ?? {}) },
    );
  }
  return { version: INDEX_VERSION, tables };
}

/** Include pack fields and declared columns in the same order as DataStore.fieldDefinitions. */
export function fieldIndexFromMappings(mappings = {}) {
  const tables = {};
  for (const [name, mapping] of Object.entries(mappings)) {
    if (!mapping?.fieldMetadata && !mapping?.fields) continue;
    const definitions = {
      [mapping.idColumn ?? `${name}id`]: {},
      ...(mapping.nameColumn ? { [mapping.nameColumn]: {} } : {}),
      ...mapping.fieldMetadata,
      ...mapping.fields,
    };
    tables[name] = indexTableFacts(definitions, mapping.schemaComplete === true, { table: name, ...mapping });
  }
  return { version: INDEX_VERSION, tables };
}

const optionValues = (value) => {
  if (value == null || value === '') return [];
  if (Array.isArray(value)) return value.flatMap(optionValues);
  if (typeof value === 'object') return value.value == null ? [] : [{ value: Number(value.value), label: value.label }];
  if (typeof value === 'string')
    return value
      .split(',')
      .filter(Boolean)
      .map((part) => ({ value: Number(part) }));
  return [{ value: Number(value) }];
};

/**
 * Violations of `tables` ({ table: rows[] }) against `index`. Internal
 * simulator keys (`__sim…`, `@odata…`) are ignored. Each violation:
 * { table, column, kind, value?, label?, expected?, state?, key?, rows, sample }; the kinds are listed in fixtures.d.mts.
 */
export function schemaViolations(
  tables = requiredArgument('schemaViolations(tables, index)', 'the state tables'),
  index = requiredArgument('schemaViolations(tables, index)', 'a schema field index'),
  {
    idColumn = (table) => index.tables[table].idColumn ?? `${table}id`,
    lookupId,
    platformValues = false,
    ...unknown
  } = {},
) {
  assertKnownOptions('schemaViolations(tables, index, options)', unknown, ['idColumn', 'lookupId', 'platformValues']);
  if (lookupId !== undefined && lookupId !== 'guid' && typeof lookupId !== 'function')
    throw new TypeError("schemaViolations(tables, index, options): lookupId must be 'guid' or a function.");
  if (index.version !== INDEX_VERSION)
    throw new TypeError(
      'schemaViolations(tables, index): another version of Mirage built this index. Build the index again with schemaFieldIndex() or fieldIndexFromMappings().',
    );
  const found = new Map();
  const add = (table, column, kind, row, extra = {}, group = [extra.value ?? '', extra.label ?? '']) => {
    const key = [table, column, kind, ...group].join('\u0000');
    const entry = found.get(key) ?? { table, column, kind, ...extra, rows: 0, sample: row[idColumn(table)] ?? null };
    entry.rows++;
    found.set(key, entry);
  };
  for (const [table, rows] of Object.entries(tables)) {
    const definition = Object.hasOwn(index.tables, table) ? index.tables[table] : undefined;
    if (!definition || !Array.isArray(rows)) continue;
    for (const row of rows) inspectRow(table, row, definition, add, lookupId);
    if (platformValues) inspectPlatformValues(table, rows, definition, add);
    for (const key of definition.keys ?? []) inspectKey(table, rows, key, definition, idColumn(table), add);
  }
  return [...found.values()].sort((a, b) => (a.table + a.column + a.kind < b.table + b.column + b.kind ? -1 : 1));
}

function inspectRow(table, row, definition, add, lookupId) {
  for (const [column, value] of Object.entries(row)) {
    if (column.startsWith('__') || column.startsWith('@')) continue;
    if (!Object.hasOwn(definition.fields, column)) {
      if (definition.schemaComplete) add(table, column, 'unknown-column', row);
      continue;
    }
    const constraint = definition.constraints?.[column];
    if (constraint) inspectConstraint(table, row, column, value, constraint, add);
    const options = definition.fields[column];
    const refused = options ? inspectOptions(table, row, column, value, options, add) : false;
    const facts = definition.columns?.[column];
    if (facts && !refused) inspectValue(table, row, column, value, facts, add, lookupId);
  }
  inspectStatus(table, row, definition, add);
}

// A value that the platform gives (option platformValues): one finding per column.
function inspectPlatformValues(table, rows, { platformValues = {} }, add) {
  for (const [column, expected] of Object.entries(platformValues))
    for (const row of rows) {
      const value = row[column];
      if (value != null && value !== '') add(table, column, 'platform-value', row, { value, expected }, []);
    }
}

// One finding per column and kind: generated rows rarely repeat a wrong value.
function inspectValue(table, row, column, value, facts, add, lookupId) {
  if (value == null || value === '') return;
  const problem = valueProblem(table, column, value, facts) ?? lookupIdProblem(table, column, value, facts, lookupId);
  if (problem) add(table, column, problem.kind, row, { value, expected: problem.expected }, []);
}

const isText = (value) => typeof value === 'string' && value !== '';
/** A reference as the store holds it: a text ID, and a table name when it gives one. */
const isReference = (value) =>
  typeof value === 'object' && isText(value.id) && (referenceTable(value) == null || isText(referenceTable(value)));

/** An ID that the asked form refuses: not a GUID, or not accepted by the caller's own check. */
function lookupIdProblem(table, column, value, facts, lookupId) {
  if (!lookupId || fieldKind(facts) !== 'lookup') return null;
  if (lookupId === 'guid') return guidKey(value.id) === null ? { kind: 'lookup-id', expected: 'a GUID' } : null;
  return lookupId(value.id, { table, column, target: referenceTable(value) ?? null })
    ? null
    : { kind: 'lookup-id', expected: 'an ID that lookupId accepts' };
}

/** The problem of an ID, a reference or a multiple choice, whose shape alone is checked; null for a good value. */
function shapeProblem(kind, value, wrongType) {
  // Fixtures may use readable IDs, so the text of an ID is not checked unless asked (lookupId). A reference stands for its ID.
  if (kind === 'guid') return typeof scalar(value) === 'string' ? null : wrongType;
  if (kind === 'lookup') return isReference(value) ? null : { kind: 'lookup-shape', expected: '{ id, logical_name }' };
  return optionValues(value).every((option) => Number.isInteger(option.value)) ? null : wrongType;
}

/** What the refusal of a conversion says about the value. */
function refusalProblem(error, wrongType) {
  const { minValue, maxValue, dateTimeBelowMinimum } = error.details ?? {};
  if (String(error.code).endsWith('ValueOutOfRange')) return { kind: 'value-range', expected: [minValue, maxValue] };
  if (dateTimeBelowMinimum) return { kind: 'value-range', expected: ['1753-01-01', '9999-12-31'] };
  return wrongType;
}

/** A number that a write would round to the precision of its column. */
function precisionProblem(kind, stored, held, { precision }) {
  if (precision === undefined || !['decimal', 'money', 'double'].includes(kind)) return null;
  // A float column holds a binary double: the nearest double of a stored 15.063 can read 15.062999999999999.
  const sameDouble = (a, b) => Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * 8 * Number.EPSILON;
  const exact = kind === 'double' ? sameDouble(stored, held) : compareNumeric(stored, held) === 0;
  return exact ? null : { kind: 'value-precision', expected: precision };
}

/** Why a row cannot hold this value: the conversion of a write refuses it, or would store another value. */
function valueProblem(table, column, value, facts) {
  const kind = fieldKind(facts);
  const wrongType = { kind: 'value-type', expected: facts.dataverseType };
  if (['guid', 'lookup', 'multichoice'].includes(kind)) return shapeProblem(kind, value, wrongType);
  // A preset may hold a choice or two-option value as a { value, label } pair.
  const held = kind === 'boolean' && !isExactNumeric(value) ? scalar(value) : value;
  let stored;
  try {
    stored = coerceValue(table, column, held, facts);
  } catch (error) {
    return refusalProblem(error, wrongType);
  }
  // A write turns the text '5' or 'true' into its value; a row keeps the text. Exact big integers are text in JSON.
  if (['integer', 'double', 'boolean'].includes(kind) && typeof held === 'string' && facts.dataverseType !== 'bigint')
    return wrongType;
  return precisionProblem(kind, stored, held, facts);
}

// The rule of DataStore.assertStateStatus. A seeded row without a state is stored as active (preset-defaults.mjs).
function inspectStatus(table, row, { fields, columns }, add) {
  const status = scalar(row.statuscode);
  const states = columns?.statuscode?.states;
  if (!states || status == null || status === '') return;
  const state = Object.hasOwn(row, 'statecode') || !Object.hasOwn(fields, 'statecode') ? scalar(row.statecode) : 0;
  const expected = states.find(([value]) => value === Number(status))?.[1];
  // The option check reports an unknown status; a partial export cannot rule it out.
  if (state == null || state === '' || expected === undefined || expected === Number(state)) return;
  const found = { value: Number(status), state: Number(state), expected };
  add(table, 'statuscode', 'status-state', row, found, [found.value, found.state]);
}

// The tuples a Dataverse write compares: a key with an empty column is not compared, and rows with one ID are one record.
function inspectKey(table, rows, { name, attributes }, definition, idColumn, add) {
  const keyOf = alternateKeyOf(attributes, undefined, alternateKeyKinds({ fields: definition.columns }, attributes));
  const groups = new Map();
  for (const row of rows) {
    const tuple = keyOf(row);
    if (tuple === null) continue;
    const id = row[idColumn];
    const group = groups.get(tuple) ?? new Map();
    group.set(id == null ? row : (guidKey(id) ?? String(id).toLowerCase()), row);
    groups.set(tuple, group);
  }
  for (const [tuple, group] of groups) {
    if (group.size < 2) continue;
    const [first] = group.values();
    const extra = { value: alternateKeyValues(first, attributes), key: name };
    for (const row of group.values()) add(table, attributes.join('+'), 'duplicate-key', row, extra, [name, tuple]);
  }
}

function inspectConstraint(table, row, column, value, { targets, maxLength }, add) {
  if (typeof value === 'string' && value.length > maxLength)
    add(table, column, 'max-length', row, { value: value.length, expected: maxLength });
  const target = referenceTable(value);
  if (targets && target && !targets.some((name) => name.toLowerCase() === String(target).toLowerCase()))
    add(table, column, 'lookup-target', row, { value: target, expected: targets });
}

/** Whether a value outside the option set was reported. */
function inspectOptions(table, row, column, value, options, add) {
  let refused = false;
  for (const option of optionValues(value)) {
    const match = options.find(([candidate]) => candidate === option.value);
    if (!match) {
      refused = true;
      add(table, column, 'option-value', row, { value: option.value, expected: options.map(([v]) => v) });
    } else if (option.label !== undefined && option.label !== match[1])
      add(table, column, 'option-label', row, { value: option.value, label: option.label, expected: match[1] });
  }
  return refused;
}

const valueText = (value) => {
  // As JSON it would look like the text that is asked for.
  if (value instanceof Date) return 'of a JavaScript Date object (give the text of its toISOString() instead)';
  let text = String(value);
  if (isExactNumeric(value)) text = value.value;
  else if (typeof value === 'string' || typeof value === 'object') text = JSON.stringify(value);
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
};
const VALUE_MESSAGES = {
  'platform-value': (v) => `value ${valueText(v.value)} fills a column that the platform gives a value (${v.expected})`,
  'value-type': (v) => `value ${valueText(v.value)} is not a valid ${v.expected} value`,
  'value-precision': (v) => `value ${valueText(v.value)} has more than ${v.expected} decimals`,
  'value-range': (v) => `value ${valueText(v.value)} outside range ${v.expected.map((n) => n ?? 'any').join(' to ')}`,
  'lookup-shape': (v) => `value ${valueText(v.value)} is not a lookup reference ${v.expected}`,
  'lookup-id': (v) => `lookup value ${valueText(v.value)} does not hold ${v.expected}`,
  'status-state': (v) => `status ${v.value} belongs to state ${v.expected}, not to state ${v.state}`,
  'duplicate-key': (v) => `alternate key ${v.key} has the value ${valueText(v.value)} more than once`,
};

/** One line per violation, grouped by table/column. */
export function formatViolations(
  violations = requiredArgument('formatViolations(violations)', 'the schemaViolations result'),
) {
  return violations.map((v) => {
    if (Object.hasOwn(VALUE_MESSAGES, v.kind))
      return `${v.table}.${v.column}: ${VALUE_MESSAGES[v.kind](v)} (${v.rows} rows, e.g. ${v.sample})`;
    if (v.kind === 'unknown-column') return `${v.table}.${v.column}: unknown column (${v.rows} rows, e.g. ${v.sample})`;
    if (v.kind === 'max-length')
      return `${v.table}.${v.column}: length ${v.value} exceeds maximum ${v.expected} (${v.rows} rows, e.g. ${v.sample})`;
    if (v.kind === 'lookup-target')
      return `${v.table}.${v.column}: target ${v.value} outside [${v.expected.join(', ')}]; name one of these tables as logical_name (${v.rows} rows, e.g. ${v.sample})`;
    if (v.kind === 'option-value')
      return `${v.table}.${v.column}: value ${v.value} outside option set [${v.expected.join(', ')}] (${v.rows} rows)`;
    return `${v.table}.${v.column}: label "${v.label}" for ${v.value}, metadata "${v.expected}" (${v.rows} rows)`;
  });
}
