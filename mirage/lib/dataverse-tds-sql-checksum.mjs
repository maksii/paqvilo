// CHECKSUM and BINARY_CHECKSUM of the TDS evaluator. A text has the checksum of its sort key: two bytes per character,
// read in groups of four, so case, accents and hyphens do not count. The recorded values of a live organization fix this
// form and the weights of A to E, H, L, N to P, S, T, the digits 1 to 3, the space and the point; the other weights are those
// of the same Windows sort table. Any other character counts by its code, which is a local value.
import { foldText } from './dataverse-values.mjs';

const NULL_CHECKSUM = 2147483647;
const LETTERS = 0x0e00;
const DIGITS = 0x0c00;
const LETTER_WEIGHTS = [
  0x02, 0x09, 0x0a, 0x1a, 0x21, 0x23, 0x25, 0x2c, 0x32, 0x35, 0x36, 0x48, 0x51, 0x70, 0x7c, 0x7e, 0x89, 0x8a, 0x91,
  0x99, 0x9f, 0xa2, 0xa4, 0xa6, 0xa7, 0xa9,
];
const DIGIT_WEIGHTS = [0x03, 0x21, 0x33, 0x46, 0x58, 0x6a, 0x7c, 0x8e, 0xa0, 0xb2];
const WEIGHTS = new Map([
  [' ', 0x0702],
  ['.', 0x0733],
  ...LETTER_WEIGHTS.map((weight, i) => [String.fromCodePoint(0x61 + i), LETTERS + weight]),
  ...DIGIT_WEIGHTS.map((weight, i) => [String(i), DIGITS + weight]),
]);

const rotate = (sum, bits) => (sum << bits) | (sum >>> (32 - bits));

function sortKey(text) {
  const units = Array.from(text.replaceAll('-', ''), (char) => WEIGHTS.get(char) ?? char.codePointAt(0) & 0xffff);
  return Buffer.from(units.flatMap((unit) => [unit >> 8, unit & 0xff]));
}

function textChecksum(text, collation) {
  const key = sortKey(foldText(text, collation).toLowerCase());
  const whole = key.length - (key.length % 4);
  let sum = 0;
  for (let i = 0; i < whole; i += 4) sum = rotate(sum, 3) ^ key.readInt32LE(i);
  for (const byte of key.subarray(whole)) sum = rotate(sum, 3) ^ byte;
  return sum;
}

const binaryChecksum = (text) => Array.from(text).reduce((sum, char) => rotate(sum, 4) ^ char.codePointAt(0), 0);

/**
 * The checksum of the values of one row. An int is its own checksum and NULL the largest int. binary: BINARY_CHECKSUM, which
 * tells case apart. textOf(value) is the SQL text of a value without its trailing spaces; the checksum of a value that is
 * neither an int nor a text is a local value.
 */
export function checksumOf(values, { binary = false, collation = 'CI_AI', textOf }) {
  const one = (value) => {
    if (value === null || value === undefined) return NULL_CHECKSUM;
    if (typeof value === 'boolean') return Number(value);
    if (Number.isInteger(value) && Math.abs(value) <= NULL_CHECKSUM) return value;
    const text = textOf(value);
    return binary ? binaryChecksum(text) : textChecksum(text, collation);
  };
  return values.map(one).reduce((sum, value) => rotate(sum, 4) ^ value);
}
