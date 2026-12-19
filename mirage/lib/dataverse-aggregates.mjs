// How the platform computes one aggregate of a Dataverse Web API query, in $apply and in FetchXML: SQL Server's result
// types and scales, and its refusals. Recorded against a live organization (query generator rounds of 2026-12-17).
import { DataError } from './data-error.mjs';
import { decimalParts, exactNumeric, fixedScaleNumeric, sumNumeric } from './exact-numeric.mjs';
import { equalityKey, fieldKind, scalar, sqlGuidSortKey } from './dataverse-values.mjs';

// The decimals SQL Server returns for a sum or an average: a decimal column is decimal(x, 10), a money one six.
const SCALE = { decimal: 10, money: 6 };
const TYPE_NAMES = {
  string: 'nvarchar',
  memo: 'ntext',
  datetime: 'datetime',
  boolean: 'bit',
  choice: 'picklist',
  multichoice: 'multiselectpicklist',
  guid: 'uniqueidentifier',
  lookup: 'lookup',
  image: 'image',
  file: 'file',
  state: 'state',
  status: 'status',
  owner: 'owner',
  customer: 'customer',
};
const MEMO = new Set(['memo', 'ntext', 'textarea']);

/** Rows in the order of the clustered index: the table's uniqueidentifier key, in SQL Server's byte order. */
export function clusteredRows(rows, idColumn) {
  return rows
    .map((row, index) => ({ row, index, key: sqlGuidSortKey(scalar(row[idColumn])) ?? '' }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.index - b.index)) // NOSONAR: three-way comparison
    .map((entry) => entry.row);
}

/**
 * The platform's name of a column type that has no sum or average, or with `ordered` no largest or smallest value; null for
 * a type that has one.
 */
export function aggregateTypeName(definition, { key = false, ordered = false } = {}) {
  if (key) return 'primarykey';
  const declared = String(definition?.dataverseType ?? '').toLowerCase();
  const kind = fieldKind(definition);
  if (ordered && kind === 'datetime') return null;
  return TYPE_NAMES[MEMO.has(declared) ? 'memo' : declared] ?? TYPE_NAMES[kind] ?? null;
}

const COUNTED_AS = {
  money: 'Microsoft.Xrm.Sdk.Money',
  multichoice: 'Microsoft.Xrm.Sdk.OptionSetValueCollection',
  file: 'System.Guid',
};
/** A distinct count is written as the value of its column, which some columns cannot hold. */
export function assertCountableColumn(definition) {
  const expected = definition?.dataverseType === 'image' ? null : COUNTED_AS[fieldKind(definition)];
  if (expected)
    throw new DataError(
      `The property provided was of type System.Int32, when the expected was of type ${expected}`,
      400,
      'InvalidQuery',
      { innerCode: '0x80060888' },
    );
}
/** A largest or smallest decimal or money value at the scale of its column; any other value as it is. */
export function extremeAggregate(value, definition) {
  const scale = SCALE[fieldKind(definition)];
  return scale == null || value == null
    ? value
    : fixedScaleNumeric(exactNumeric(String(scalar(value))), scale, 'Decimal');
}

/** An aggregate over no rows: zero for a whole number, absent for any other column. */
export const emptyAggregate = (definition) => (fieldKind(definition) === 'integer' ? 0 : null);

function exactAverage(values, scale) {
  const total = decimalParts(sumNumeric(values));
  // SQL Server divides at ten decimals and drops the rest; a money result is then rounded to its own scale.
  const digits = 10n ** BigInt(10);
  const quotient = (total.coefficient * digits) / (BigInt(values.length) * 10n ** BigInt(total.scale));
  const text = String(quotient < 0n ? -quotient : quotient).padStart(11, '0');
  const average = exactNumeric(`${quotient < 0n ? '-' : ''}${text.slice(0, -10)}.${text.slice(-10)}`);
  return fixedScaleNumeric(average, scale, 'Decimal');
}

/** The sum or average of the non-null values, read in clustered order (a Double sum depends on it); null without values. */
export function numericAggregate(method, values, definition) {
  if (!values.length) return null;
  const kind = fieldKind(definition);
  const scale = SCALE[kind];
  if (scale != null)
    return method === 'sum' ? fixedScaleNumeric(sumNumeric(values), scale, 'Decimal') : exactAverage(values, scale);
  if (kind === 'integer') {
    const total = values.reduce((sum, value) => sum + decimalParts(value).coefficient, 0n);
    return exactNumeric(String(method === 'sum' ? total : total / BigInt(values.length)));
  }
  const total = values.reduce((sum, value) => sum + Number(scalar(value)), 0);
  return method === 'sum' ? total : total / values.length;
}

export const distinctValues = (values, collation = 'CI_AI') => [
  ...new Map(values.map((value) => [JSON.stringify(equalityKey(value, collation)), value])).values(),
];
