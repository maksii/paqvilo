import { DataError } from './data-error.mjs';
const error = (message) => new DataError(message, 400, 'InvalidRequest', { innerCode: '0x80060888' });
const MAX_INT64 = 9223372036854775807n;

// A followed cookie positions the rows by value, but the $top budget uses the new page size for
// each preceding page. A $top that fits on one page applies to this page alone (live cov15-odata-query).
export function remainingPageTop(top, pageSize, previous) {
  return top <= pageSize ? top : Math.max(0, top - previous);
}

/** The whole number a $top text holds, as a BigInt; null for any other text. */
export function topNumber(value) {
  const raw = String(value);
  let first = 0,
    last = raw.length;
  const white = (at) => raw.codePointAt(at) === 32 || (raw.codePointAt(at) >= 9 && raw.codePointAt(at) <= 13);
  while (first < last && white(first)) first++;
  while (last > first && white(last - 1)) last--;
  const text = raw.slice(first, last);
  if (!/^[+-]?\d+$/.test(text) || text.replace(/^[+-]?0*/, '').length > 19) return null;
  const n = BigInt(text);
  return n < 0n || n > MAX_INT64 ? null : n;
}

export function parseDataverseTop(value, { occurrences = 1 } = {}) {
  if (occurrences > 1)
    throw error("Query option '$top' was specified more than once, but it must be specified at most once.");
  if (value == null) return null;
  const n = topNumber(value);
  if (n === null)
    throw error(
      `Invalid value '${value}' for $top query option found. The $top query option requires a non-negative integer value.`,
    );
  if (n === 0n) throw error('Invalid value for $top query option.');
  if (n > 2147483647n)
    throw error(
      `The limit of '2147483647' for Top query has been exceeded. The value from the incoming request is '${n}'.`,
    );
  return Number(n);
}
