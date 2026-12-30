// A partial export gives some field constraints but cannot rule out other columns or choices.
// Complete tables also check column names and option sets. Data packs check
// their presets against a field index derived from solution XML
// (schemaFieldIndex); `data generate` checks generated rows against the
// bootstrapped state's mapping metadata (fieldIndexFromMappings).
import { assertKnownOptions } from './known-options.mjs';
import { requiredArgument } from './required-argument.mjs';
import { tableFields } from './solution-fields.mjs';

const OPTION_TYPES = new Set(['picklist', 'multiselectpicklist', 'state', 'status']);

/** Compact index entry for one field: null, or [[value, label], ...] for option columns. */
function fieldEntry(definition) {
  if (definition.optionSetOpen === true) return null;
  if (!OPTION_TYPES.has(definition.dataverseType)) return null;
  return (definition.options ?? []).map((option) => [option.value, option.label]);
}

// Keep the fields array/null format. Older saved indexes lack constraints and still check columns and choices.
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

/** Index of declared fields from a raw solution schema (importSolutionData().schema). */
export function schemaFieldIndex(schema, tableNames) {
  const tables = {};
  for (const name of [...new Set(tableNames)].sort((a, b) => (a < b ? -1 : Number(a > b)))) {
    const table = Object.hasOwn(schema.tables, name) ? schema.tables[name] : undefined;
    if (!table?.attributes) continue;
    const fields = tableFields(schema, name, { provenance: false });
    tables[name] = indexTable(
      Object.fromEntries(Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : Number(a > b)))),
      table.schemaComplete === true,
    );
  }
  return { tables };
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
    tables[name] = indexTable(definitions, mapping.schemaComplete === true);
  }
  return { tables };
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
 * { table, column, kind: "unknown-column" | "option-value" | "option-label" | "lookup-target" | "max-length",
 *   value?, label?, expected?, rows, sample }.
 */
export function schemaViolations(
  tables = requiredArgument('schemaViolations(tables, index)', 'the state tables'),
  index = requiredArgument('schemaViolations(tables, index)', 'a schema field index'),
  { idColumn = (table) => `${table}id`, ...unknown } = {},
) {
  assertKnownOptions('schemaViolations(tables, index, options)', unknown, ['idColumn']);
  const found = new Map();
  const add = (table, column, kind, row, extra = {}) => {
    const key = [table, column, kind, extra.value ?? '', extra.label ?? ''].join('\u0000');
    const entry = found.get(key) ?? { table, column, kind, ...extra, rows: 0, sample: row[idColumn(table)] ?? null };
    entry.rows++;
    found.set(key, entry);
  };
  for (const [table, rows] of Object.entries(tables)) {
    const definition = Object.hasOwn(index.tables, table) ? index.tables[table] : undefined;
    if (!definition || !Array.isArray(rows)) continue;
    for (const row of rows) inspectRow(table, row, definition, add);
  }
  return [...found.values()].sort((a, b) => (a.table + a.column + a.kind < b.table + b.column + b.kind ? -1 : 1));
}

function inspectRow(table, row, definition, add) {
  for (const [column, value] of Object.entries(row)) {
    if (column.startsWith('__') || column.startsWith('@')) continue;
    if (!Object.hasOwn(definition.fields, column)) {
      if (definition.schemaComplete) add(table, column, 'unknown-column', row);
      continue;
    }
    const constraint = definition.constraints?.[column];
    if (constraint) inspectConstraint(table, row, column, value, constraint, add);
    const options = definition.fields[column];
    if (!options) continue;
    inspectOptions(table, row, column, value, options, add);
  }
}

function inspectConstraint(table, row, column, value, { targets, maxLength }, add) {
  if (typeof value === 'string' && value.length > maxLength)
    add(table, column, 'max-length', row, { value: value.length, expected: maxLength });
  const target = value?.logical_name;
  if (targets && target && !targets.some((name) => name.toLowerCase() === String(target).toLowerCase()))
    add(table, column, 'lookup-target', row, { value: target, expected: targets });
}

function inspectOptions(table, row, column, value, options, add) {
  for (const option of optionValues(value)) {
    const match = options.find(([candidate]) => candidate === option.value);
    if (!match) add(table, column, 'option-value', row, { value: option.value, expected: options.map(([v]) => v) });
    else if (option.label !== undefined && option.label !== match[1])
      add(table, column, 'option-label', row, { value: option.value, label: option.label, expected: match[1] });
  }
}

/** One line per violation, grouped by table/column. */
export function formatViolations(
  violations = requiredArgument('formatViolations(violations)', 'the schemaViolations result'),
) {
  return violations.map((v) => {
    if (v.kind === 'unknown-column') return `${v.table}.${v.column}: unknown column (${v.rows} rows, e.g. ${v.sample})`;
    if (v.kind === 'max-length')
      return `${v.table}.${v.column}: length ${v.value} exceeds maximum ${v.expected} (${v.rows} rows, e.g. ${v.sample})`;
    if (v.kind === 'lookup-target')
      return `${v.table}.${v.column}: target ${v.value} outside [${v.expected.join(', ')}] (${v.rows} rows, e.g. ${v.sample})`;
    if (v.kind === 'option-value')
      return `${v.table}.${v.column}: value ${v.value} outside option set [${v.expected.join(', ')}] (${v.rows} rows)`;
    return `${v.table}.${v.column}: label "${v.label}" for ${v.value}, metadata "${v.expected}" (${v.rows} rows)`;
  });
}
