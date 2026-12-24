// CHECKSUM and BINARY_CHECKSUM of the TDS evaluator, in the forms that the recorded values of a live organization fix. A
// text has the checksum of its sort key: two bytes per character, read in groups of four, so case and accents do not
// count, nor do a hyphen, an apostrophe and a character above U+FFFF. Every other type has a form of its own bytes.
// Recorded: the weights of the space, the point, _ / @ # & ( , : + € tab, line feed, 日, Ж and most Latin letters, and one
// value per type. The other weights of letters and digits are those of the same Windows sort table. Any other character
// counts by its code, which is a local value.
import { foldText } from './dataverse-values.mjs';
import { decimalParts } from './exact-numeric.mjs';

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
  ['\t', 0x0705],
  ['\n', 0x0706],
  ['#', 0x071f],
  ['&', 0x0725],
  ['(', 0x0727],
  [',', 0x072f],
  ['.', 0x0733],
  ['/', 0x0735],
  [':', 0x0737],
  ['@', 0x073e],
  ['_', 0x0744],
  ['€', 0x0793],
  ['+', 0x0803],
  ['ж', 0x101e],
  ['日', 0xbc06],
  ...LETTER_WEIGHTS.map((weight, i) => [String.fromCodePoint(0x61 + i), LETTERS + weight]),
  ...DIGIT_WEIGHTS.map((weight, i) => [String(i), DIGITS + weight]),
]);
// Letters that sort as others.
const EXPANDED = { ß: 'ss', ø: 'o', ł: 'l' };
const IGNORED = /[-'\u{10000}-\u{10ffff}]/gu;

const rotate = (sum, bits) => (sum << bits) | (sum >>> (32 - bits));
const ofBytes = (bytes) => bytes.reduce((sum, byte) => rotate(sum, 4) ^ byte, 0);
// The two halves of 64 bits.
const ofHalves = (bits) => Number(BigInt.asIntN(32, bits ^ (bits >> 32n)));

function sortKey(text) {
  const units = Array.from(
    text.replaceAll(IGNORED, '').replaceAll(/[ßøł]/g, (char) => EXPANDED[char]),
    (char) => WEIGHTS.get(char) ?? char.codePointAt(0),
  );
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

const scaled = (value, scale) => {
  const parts = decimalParts(value.decimal ?? value);
  return parts.scale > scale
    ? parts.coefficient / 10n ** BigInt(parts.scale - scale)
    : parts.coefficient * 10n ** BigInt(scale - parts.scale);
};
// The four groups of 32 bits of the number at 37 decimals. Only 1.5 is recorded, at any scale of its type.
const DECIMAL_SCALE = 37;
function decimalChecksum(value) {
  const bits = BigInt.asUintN(128, scaled(value, DECIMAL_SCALE));
  return [0n, 32n, 64n, 96n].reduce((sum, shift) => rotate(sum, 4) ^ Number(BigInt.asIntN(32, bits >> shift)), 0);
}

const float = Buffer.alloc(8);
function floatChecksum(value) {
  float.writeDoubleLE(value);
  return float.readInt32LE(0) ^ float.readInt32LE(4);
}

const DAY_MS = 86_400_000;
const FIRST_DAY = Date.UTC(1900, 0, 1);
const TICKS_PER_MS = 10_000n;
// A time by its ticks of 100 ns; a date by its days since 1900. A date with a time of day also counts that time, which is
// not recorded.
function dateChecksum(date, kind) {
  const days = Math.floor((date.getTime() - FIRST_DAY) / DAY_MS);
  const time = ofHalves(BigInt(date.getTime() - FIRST_DAY - days * DAY_MS) * TICKS_PER_MS);
  return kind === 'time' ? time : days ^ time;
}

const GUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// The bytes of a GUID as SQL Server stores them: its first three groups are little-endian.
function guidBytes(text) {
  const bytes = Buffer.from(text.replaceAll('-', ''), 'hex');
  bytes.subarray(0, 4).reverse();
  bytes.subarray(4, 6).reverse();
  bytes.subarray(6, 8).reverse();
  return bytes;
}

function numberChecksum(value, type) {
  if (type === 'money' || type === 'smallmoney') return ofHalves(scaled(value, 4));
  if (typeof value === 'object') return decimalChecksum(value);
  if (type === 'float' || !Number.isSafeInteger(value)) return floatChecksum(value);
  return Math.abs(value) <= NULL_CHECKSUM ? value : ofHalves(BigInt(value));
}

/**
 * The checksum of the values of one row; NULL has the largest int. binary: BINARY_CHECKSUM, which tells the case of a text
 * apart. types holds the static type of each value, or null where it is not known. textOf(value) is the SQL text of a value
 * without its trailing spaces. The value of a masked column is the text of its mask, whatever type the column has.
 */
export function checksumOf(values, { binary = false, collation = 'CI_AI', textOf, types = [] }) {
  const one = (value, i) => {
    const { type, kind } = types[i] ?? {};
    if (value === null || value === undefined) return NULL_CHECKSUM;
    if (typeof value === 'boolean') return Number(value);
    if (typeof value === 'bigint') return ofHalves(value);
    if (value instanceof Date) return dateChecksum(value, kind);
    if (Buffer.isBuffer(value)) return ofBytes(value);
    if (typeof value !== 'string') return numberChecksum(value, type);
    if (type === 'uniqueidentifier' && GUID.test(value)) return ofBytes(guidBytes(value));
    const text = textOf(value);
    return binary ? binaryChecksum(text) : textChecksum(text, collation);
  };
  return values.map(one).reduce((sum, value) => rotate(sum, 4) ^ value);
}
