// The column types the SQL (TDS) endpoint sends, as recorded against a live organization (two agreeing runs): every date
// and time as datetime2(7), a datetimeoffset as text, a time as its ticks, every exact number as decimal(38,17), every text
// as nvarchar(max), a version number as text, and every column nullable. The evaluator keeps SQL Server's own types,
// which the recorded SQL Server cases check.
import { fail } from './dataverse-tds-sql-sources.mjs';
import { decimalParts } from './exact-numeric.mjs';

const PRECISION = 38;
const SCALE = 17;
const TICKS_PER_MS = 10000n;
const MINUTE_MS = 60_000;
const HOLDS = 10n ** BigInt(PRECISION - SCALE);
const isNull = (value) => value === null || value === undefined;
const pad = (number) => String(number).padStart(2, '0');

// `1/2/2026 12:00:00 AM +00:00`
function offsetText(date) {
  const offset = date.offset ?? 0;
  const local = new Date(date.getTime() + offset * MINUTE_MS);
  const hours = local.getUTCHours();
  const day = `${local.getUTCMonth() + 1}/${local.getUTCDate()}/${local.getUTCFullYear()}`;
  const time = `${hours % 12 || 12}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}`;
  const zone = `${offset < 0 ? '-' : '+'}${pad(Math.trunc(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  return `${day} ${time} ${hours < 12 ? 'AM' : 'PM'} ${zone}`;
}

const midnight = (date) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
const ticks = (date) => BigInt(date.getTime() - midnight(date)) * TICKS_PER_MS;

// How a kind of the evaluator is sent: the type and the value.
const KINDS = {
  datetimeoffset: { type: 'nvarchar', value: offsetText },
  time: { type: 'bigint', value: ticks },
  rowversion: { type: 'nvarchar', value: String },
};

const DATES = new Set(['date', 'datetime', 'datetime2', 'smalldatetime']);
const EXACT = new Set(['decimal', 'numeric', 'money', 'smallmoney']);
const TEXTS = new Set(['char', 'nchar', 'nvarchar', 'varchar']);

// Whether a value is a number that decimal(38,17) holds. The text of a mask is none, and its column keeps its own type. A
// number of 22 or more integer digits fails the query (recorded).
function fits(value) {
  const parts = decimalParts(value.decimal ?? value);
  if (!parts) return false;
  const whole = parts.coefficient / 10n ** BigInt(parts.scale);
  if (whole >= HOLDS || whole <= -HOLDS) fail(8115, 'Arithmetic Overflow.');
  return true;
}

function wireColumn(column, values) {
  const { name, type, kind } = column;
  if (kind) return { name, type: KINDS[kind].type, nullable: true };
  if (DATES.has(type)) return { name, type: 'datetime2', scale: 7, nullable: true };
  if (TEXTS.has(type)) return { name, type: 'nvarchar', length: 'max', nullable: true };
  if (EXACT.has(type) && values.every((value) => isNull(value) || fits(value)))
    return { name, type: 'decimal', precision: PRECISION, scale: SCALE, nullable: true };
  return { ...column, nullable: true };
}

/** A result set of the evaluator with the columns, and the values, the endpoint sends. */
export function wireResultSet({ columns, rows }) {
  const converts = columns.map(({ kind }) => KINDS[kind]?.value);
  return {
    columns: columns.map((column, i) =>
      wireColumn(
        column,
        rows.map((row) => row[i]),
      ),
    ),
    rows: converts.some(Boolean)
      ? rows.map((row) => row.map((value, i) => (isNull(value) || !converts[i] ? value : converts[i](value))))
      : rows,
  };
}
