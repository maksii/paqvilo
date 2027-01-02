import { DataError } from './data-error.mjs';
import { foldText, padless, fieldKind, parseDateValue, guidKey } from './dataverse-values.mjs';
import { scalar, field } from './record-values.mjs';
import { decimalParts } from './exact-numeric.mjs';
import { pagedRecordsOf, readRecordValues } from './record-tables.mjs';

// Normalize known source types like key lookup; unknown columns keep the store's
// legacy scalar coercions. Exact integer/decimal digits never pass Number.
const dateScalar = (raw) => {
  const parsed = parseDateValue(raw);
  return parsed ? ['date', String(parsed.ms)] : undefined;
};
const numericScalar = (raw) => {
  const parts = decimalParts(typeof raw === 'boolean' ? Number(raw) : raw);
  return parts ? ['number', String(parts.coefficient), parts.scale] : undefined;
};
const doubleScalar = (raw) => {
  const number = Number(raw);
  return Number.isFinite(number) ? ['double', String(number)] : undefined;
};
const guidScalar = (raw) => {
  const guid = guidKey(raw);
  return guid ? ['guid', guid] : undefined;
};
const booleanScalar = (raw) => {
  if (typeof raw === 'boolean' || typeof raw === 'number') return ['boolean', Number(Boolean(raw))];
  const text = String(raw).trim().toLowerCase();
  if (['true', '1', 'yes'].includes(text)) return ['boolean', 1];
  if (['false', '0', 'no'].includes(text)) return ['boolean', 0];
  return undefined;
};
const knownScalar = (raw, kind) => {
  if (kind === 'datetime') return dateScalar(raw);
  if (['integer', 'decimal', 'money', 'number', 'choice'].includes(kind)) return numericScalar(raw);
  if (kind === 'double') return doubleScalar(raw);
  if (kind === 'guid' || kind === 'lookup') return guidScalar(raw);
  if (kind === 'boolean') return booleanScalar(raw);
  return undefined;
};

/* NOSONAR */ const alternateKeyScalar = (value, collation = 'CI_AI', kind) => {
  const raw = scalar(value);
  const known = knownScalar(raw, kind);
  if (known !== undefined) return known;
  return foldText(
    padless(typeof scalar(value) === 'boolean' ? Number(scalar(value)) : scalar(value)).replace(
      /^([({])([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})([)}])$/i,
      (match, opening, valueText, closing) => {
        if ((opening === '{' && closing === '}') || (opening === '(' && closing === ')')) return valueText;
        return match;
      },
    ),
    collation,
  );
};

export const activeAlternateKeys = (mapping) =>
  (mapping.alternateKeys ?? []).filter((key) => (key.indexStatus ?? 'Active') === 'Active');
export const alternateKeyAttributes = (key) => key.attributes ?? key.keyAttributes ?? [];
export const alternateKeyValues = (row, attributes) => attributes.map((name) => scalar(field(row, name)));
export const alternateKeyKinds = (mapping, attributes) =>
  Object.fromEntries(
    attributes.map((attribute) => {
      const name = /^_(.+)_value$/.exec(attribute)?.[1] ?? attribute;
      const find = (fields) =>
        fields && typeof fields === 'object'
          ? (fields[name] ?? fields[Object.keys(fields).find((key) => key.toLowerCase() === name.toLowerCase())])
          : undefined;
      return [attribute, fieldKind(find(mapping.fields) ?? find(mapping.fieldMetadata))];
    }),
  );
export const alternateKeyOf =
  (attributes, collation = 'CI_AI', kinds = {}) =>
  (row) => {
    const values = alternateKeyValues(row, attributes);
    return !values.length || values.some((value) => value == null || value === '')
      ? null
      : JSON.stringify(values.map((value, index) => alternateKeyScalar(value, collation, kinds[attributes[index]])));
  };
export const duplicateAlternateKey = (key, attributes, values) =>
  new DataError(
    `A record that has the attribute values ${values.join(', ')} already exists. The entity key ${key.name ?? attributes.join('_')} requires that this set of attributes contains unique values. Select unique values and try again.`,
    412,
    'DuplicateRecord',
    { innerCode: '0x80040237' },
  );

const awaitingActivation = (key) =>
  key.source && key.indexStatus === undefined && !key.builtIn && key.attributes?.length;

// A slice replaces patched rows and appends inserts. Keep the original rows for Solution keys awaiting
// activation so the installer can report pre-existing duplicates exactly as it does for a standalone preset.
// `base` are the rows of its base preset, which seed as a startup preset does.
export function snapshotSolutionKeys(state, selected, base = {}) {
  const seeds = new Map();
  for (const table of selected) {
    const mapping = state.mappings[table];
    const keys = mapping?.alternateKeys?.filter(awaitingActivation);
    const rows = state.tables[table] ?? [];
    const added = Object.hasOwn(base, table) ? base[table] : [];
    if (!keys?.length || !(rows.length || added.length)) continue;
    const kept = pagedRecordsOf(rows)?.fork() ?? rows.slice();
    seeds.set(table, {
      mapping,
      keys,
      rows: added.length ? [...readRecordValues(kept), ...readRecordValues(added)] : kept,
    });
  }
  return seeds;
}

const rowIdentity = (row, mapping, table) => alternateKeyScalar(row[mapping.idColumn ?? `${table}id`], 'CI_AS');

// Only inspect the snapshot on a collision. Both rows must already have had this exact normalized tuple.
function originalTuples(seed, key, table, collation) {
  const tuples = new Map();
  if (!awaitingActivation(key) || !seed?.keys.some((entry) => entry.name === key.name && entry.source === key.source))
    return tuples;
  const keyOf = alternateKeyOf(key.attributes, collation, alternateKeyKinds(seed.mapping, key.attributes));
  for (const row of readRecordValues(seed.rows)) tuples.set(rowIdentity(row, seed.mapping, table), keyOf(row));
  return tuples;
}

/** Linear preflight over the final additive rows, before a caller can save them. */
export function assertDatasetAlternateKeys(mappings, tables, selected, collation = 'CI_AI', seeds) {
  for (const table of selected) {
    const mapping = Object.hasOwn(mappings, table) ? mappings[table] : {};
    const rows = Object.hasOwn(tables, table) ? tables[table] : [];
    for (const key of activeAlternateKeys(mapping))
      assertTableKey(mapping, table, rows, key, collation, seeds?.get(table));
  }
}

function assertTableKey(mapping, table, rows, key, collation, seed) {
  const attributes = alternateKeyAttributes(key),
    keyOf = alternateKeyOf(attributes, collation, alternateKeyKinds(mapping, attributes)),
    seen = new Map();
  let original;
  for (const row of readRecordValues(rows)) {
    const tuple = keyOf(row);
    if (tuple === null) continue;
    const identity = rowIdentity(row, mapping, table);
    if (seen.has(tuple) && seen.get(tuple) !== identity) {
      original ??= originalTuples(seed, key, table, collation);
      if (original.get(seen.get(tuple)) !== tuple || original.get(identity) !== tuple)
        throw duplicateAlternateKey(key, attributes, alternateKeyValues(row, attributes));
    }
    seen.set(tuple, identity);
  }
}
