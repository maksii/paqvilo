// The dates, times, GUIDs and lists a direct Dataverse request writes in a $filter, as the service reads their text.
// Evidence: the Dataverse filter runs of 2026-12-17.
import { DataError } from './data-error.mjs';

const pad = (value) => String(value).padStart(2, '0');
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const isLeap = (year) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const isCalendarDate = (year, month, day) =>
  year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= DAYS[month - 1] + (month === 2 && isLeap(year) ? 1 : 0);
const isoDate = (year, month, day) =>
  isCalendarDate(year, month, day) ? `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}` : null;

/** An Edm.Date literal as yyyy-MM-dd, or null. The month and the day may have one digit. */
export function exactDate(text) {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  return match && isoDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?([Zz]|[+-]\d{2}:\d{2})$/;
const LOOKS_LIKE_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
function isDateTime(text) {
  const match = DATE_TIME.exec(text);
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map((part) => Number(part ?? 0));
  const offset = /^[+-](\d{2}):(\d{2})$/.exec(match[8]);
  const offsetMinutes = offset ? Number(offset[1]) * 60 + Number(offset[2]) : 0;
  return (
    isCalendarDate(year, month, day) &&
    hour < 24 &&
    minute < 60 &&
    second < 60 &&
    offsetMinutes <= 840 &&
    !(offset && Number(offset[2]) > 59)
  );
}
/** An Edm.DateTimeOffset literal, or null; text that starts as one and is none is refused. */
export function exactDateTime(text, refuse) {
  if (isDateTime(text)) return text.toUpperCase();
  if (refuse && LOOKS_LIKE_DATE_TIME.test(text))
    refuse(
      `The DateTimeOffset text '${text}' should be in format 'yyyy-mm-ddThh:mm:ss('.'s+)?(zzzzzz)?' and each field value is within valid range.`,
    );
  return null;
}

export function exactTime(text) {
  const match = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.\d{1,7})?)?$/.exec(text);
  return Boolean(match) && Number(match[1]) < 24 && Number(match[2]) < 60 && Number(match[3] ?? 0) < 60;
}

const GUID_TEXT = [
  /^[\da-f]{32}$/i,
  /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i,
  /^\{[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\}$/i,
  /^\([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\)$/i,
];
/** The GUID a text names, with or without dashes, braces or parentheses, or null. */
export function parseGuidText(text) {
  const value = text.trim();
  if (!GUID_TEXT.some((pattern) => pattern.test(value))) return null;
  const hex = value.replace(/[^\da-f]/gi, '').toLowerCase();
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

const CLOCK = String.raw`(?:[T ]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(Z|[+-]\d{2}:\d{2})?)?`;
const LOOSE = [
  { pattern: new RegExp(String.raw`^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?${CLOCK}$`, 'i'), fields: [1, 2, 3] },
  { pattern: new RegExp(String.raw`^(\d{1,2})[-/](\d{1,2})[-/](\d{4})${CLOCK}$`, 'i'), fields: [3, 1, 2] },
];
/** Quoted text compared with a date and time, as the invariant culture reads it: an Edm.DateTimeOffset literal, or null. */
export function looseDateTime(text, now) {
  const value = text.trim();
  if (/^\d*$/.test(value)) return null;
  if (exactTime(value)) {
    const [hour, minute, second = '00'] = value.split(':');
    return `${new Date(now).toISOString().slice(0, 10)}T${pad(hour)}:${pad(minute)}:${second.length < 2 ? pad(second) : second}Z`;
  }
  for (const { pattern, fields } of LOOSE) {
    const match = pattern.exec(value);
    if (!match) continue;
    const date = isoDate(...fields.map((field) => Number(match[field] ?? 1)));
    const fraction = match[7] ? `.${match[7]}` : '';
    const result = `${date}T${pad(match[4] ?? 0)}:${match[5] ?? '00'}:${match[6] ?? '00'}${fraction}${match[8] ?? 'Z'}`;
    return date && isDateTime(result) ? result.toUpperCase() : null;
  }
  // Month names: 17 December 2026, Dec 17 2026, Thu, 17 Dec 2026 10:00:00 GMT.
  if (!/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i.test(value) || !/\b\d{4}\b/.test(value))
    return null;
  const parsed = Date.parse(/(?:GMT|Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value} UTC`);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/** A query function's value for a date column: the date its text names, also a time of today and 1.5 for January 5. */
export const parameterDateTime = (value, now) => (typeof value === 'string' && textDateTime(value, now)) || value;
function textDateTime(text, now) {
  const span = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(text);
  if (span) return looseDateTime([span[1], span[2], span[3]].map((part) => pad(part ?? 0)).join(':'), now);
  const day = /^(\d{1,2})\.(\d{1,2})$/.exec(text);
  if (!day) return looseDateTime(text, now);
  const date = isoDate(new Date(now).getUTCFullYear(), Number(day[1]), Number(day[2]));
  return date ? `${date}T00:00:00Z` : null;
}

const COMMA_EXPECTED =
  "Invalid JSON. A comma character ',' was expected in scope 'Array'. Every two elements in an array and properties of an object must be separated by commas.";
const COMMA_FOUND =
  "Invalid JSON. An unexpected comma was found in scope 'Array'. A comma is only valid between properties of an object or between elements of an array.";
const UNRECOGNISED = 'Invalid JSON. A token was not recognized in the JSON content.';

// The items of a list of text: every one is quoted, or null.
function textItems(body, refuse) {
  const parts = [];
  let at = 0;
  while (at < body.length) {
    const character = body[at];
    if (/\s/.test(character)) at++;
    else if (character === ',') {
      parts.push(',');
      at++;
    } else if (character === "'" || character === '"') {
      const end = quotedEnd(body, at);
      parts.push({ text: body.slice(at + 1, end) });
      at = end + 1;
    } else {
      const word = bareNull(body, at, refuse);
      parts.push({ value: null });
      at += word.length;
    }
  }
  return parts;
}
// The position of the quote that closes the item quoted at `at` (or the end of the body); a single quote is doubled
// inside an item it quotes.
function quotedEnd(body, at) {
  const character = body[at];
  let end = at + 1;
  while (end < body.length) {
    if (body[end] !== character) end += 1;
    else if (character === "'" && body[end + 1] === "'") end += 2;
    else break;
  }
  return end;
}
// The unquoted word at `at`, which only null may be.
function bareNull(body, at, refuse) {
  const character = body[at];
  const word = /^[^,\s]+/.exec(body.slice(at))[0];
  if (word !== 'null') refuse(`String item should be single/double quoted: '${character === 'n' ? word : character}'.`);
  return word;
}
// GUIDs and dates may stand without quotes: the list is split at its commas.
function looseItems(body) {
  return body.split(',').flatMap((piece, index) => {
    const text = piece.trim();
    const quoted = /^(['"])([\s\S]*)\1$/.exec(text);
    const items = quoted ? [{ text: quoted[2].replaceAll("''", "'") }] : [text === 'null' ? { value: null } : { text }];
    if (!quoted && /^['"]/.test(text)) items.push({ broken: true });
    return index ? [',', ...items] : items;
  });
}
const NESTED = {
  '[': "An unexpected 'StartArray' node was found",
  '{': "An unexpected 'StartObject' node was found for property named ''",
};
// A number as .NET writes it back: a decimal keeps its digits, one with an exponent is a double.
function numberText(number) {
  if (/e/i.test(number)) return String(Number(number));
  return number.replace(/\.$/, '').replace(/^(-?)\./, '$10.');
}
function numberItem(rest, number, refuse) {
  // Every character of a number belongs to it (live open16 t.259, a GUID or a date without quotes).
  const run = /^-?[\d.eE+-]+/.exec(rest)[0];
  if (run !== number) refuse(`Invalid JSON. The value '${run}' is not a valid number.`);
  return { value: Number(number), integral: /^-?\d+$/.test(number), shown: numberText(number) };
}
// Refuse the text at the start of `rest`, which no JSON item starts with.
function refuseJsonToken(rest, parts, refuse) {
  if (rest[0] === '-') {
    refuse(`Invalid JSON. The value '${/^-?[\d.eE+-]*/.exec(rest)[0]}' is not a valid number.`);
  } else if (NESTED[rest[0]] && (!parts.length || parts.at(-1) === ',')) {
    refuse(`${NESTED[rest[0]]} when reading from the JSON reader. A 'PrimitiveValue' node was expected.`);
  } else {
    // Text after an item with no comma between them is a missing comma, anything else an unknown token.
    refuse(parts.length && parts.at(-1) !== ',' ? COMMA_EXPECTED : UNRECOGNISED);
  }
}
const JSON_ESCAPES = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
// The text of a JSON string item: either quote ends it, a backslash escapes, and a doubled apostrophe stays two
// (live cov8-odata-query function.doubleQuotedStringList .jsonEscapes, .doubledApostropheInDoubleQuotes, .singleQuotedDoubled).
function jsonStringText(inner) {
  return inner.replace(/\\(u[\da-fA-F]{4}|.)/g, (_, escape) =>
    escape.length === 5 ? String.fromCodePoint(Number.parseInt(escape.slice(1), 16)) : (JSON_ESCAPES[escape] ?? escape),
  );
}
function jsonItems(body, refuse) {
  const parts = [];
  let at = 0;
  while (at < body.length) {
    const rest = body.slice(at);
    const space = /^\s+/.exec(rest);
    const number = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest)?.[0];
    const word = /^(?:true|false|null)(?![\w$])/.exec(rest)?.[0];
    const quoted = /^'(?:[^'\\]|\\.)*'|^"(?:[^"\\]|\\.)*"/.exec(rest)?.[0];
    let length = 1;
    if (space) length = space[0].length;
    else if (rest[0] === ',') parts.push(',');
    else if (quoted) {
      parts.push({ text: jsonStringText(quoted.slice(1, -1)) });
      length = quoted.length;
    } else if (word) {
      parts.push({ value: { true: true, false: false, null: null }[word] });
      length = word.length;
    } else if (number) {
      parts.push(numberItem(rest, number, refuse));
      length = number.length;
    } else refuseJsonToken(rest, parts, refuse);
    at += length;
  }
  return parts;
}

const INTEGER_LIMITS = { 'Edm.Int32': 2147483647 };
// The number an Int32 item names: its value, or its text when that is an integer, NaN otherwise.
function int32Value(item, text) {
  if (text === undefined) return item.value;
  return /^\s*-?\d+\s*$/.test(text) ? Number(text) : Number.NaN;
}
function itemFits(item, edm) {
  const text = item.text;
  if (item.value === null) return true;
  switch (edm) {
    case 'Edm.String':
      return text !== undefined;
    case 'Edm.Guid':
      return text !== undefined && parseGuidText(text) !== null;
    case 'Edm.DateTimeOffset':
      return (
        text !== undefined &&
        ((text.trimStart().length === 10 && exactDate(text.trimStart()) !== null) ||
          exactDateTime(text.trimStart()) !== null)
      );
    case 'Edm.Date':
      return text !== undefined && exactDate(text) !== null;
    case 'Edm.Boolean':
      return typeof item.value === 'boolean';
    case 'Edm.Int32': {
      const value = int32Value(item, text);
      return item.integral !== false && Number.isInteger(value) && Math.abs(value) <= INTEGER_LIMITS[edm];
    }
    case 'Edm.Double':
      return text === undefined ? typeof item.value === 'number' : text.trim() !== '' && Number.isFinite(Number(text));
    default:
      return typeof item.value === 'number';
  }
}
/** The texts of a JSON list that passed assertListText. */
export function listValues(list) {
  return jsonItems(list.slice(1, -1), (message) => {
    throw new DataError(message, 400, 'InvalidQuery', { innerCode: '0x80060888' });
  })
    .filter((part) => part !== ',')
    .map((part) => part.text ?? (part.value === null ? null : String(part.value)));
}
/**
 * Refuse a list operand of `in`, or the list of a query function, the service cannot read for a column of type `edm`; null
 * reads any JSON list.
 */
export function assertListText(list, edm, refuse, { nullable = true } = {}) {
  const body = list.slice(1, -1);
  if (body.trim() === '') return;
  const parts = listParts(list[0] === '(', body, edm, refuse);
  assertCommas(parts, refuse);
  if (!edm) return;
  for (const item of parts) {
    if (item === ',') continue;
    if (item.value === null && !nullable)
      refuse(
        `A null value was found with the expected type '${edm}[Nullable=False]'. The expected type '${edm}[Nullable=False]' does not allow null values.`,
      );
    if (!itemFits(item, edm)) refuseItem(item, edm, refuse);
  }
}
// The items and commas of a list's body, read as the service reads a list in parentheses or brackets for the column type.
function listParts(parentheses, body, edm, refuse) {
  if (parentheses && edm === 'Edm.String') return textItems(body, refuse);
  if (parentheses && ['Edm.Guid', 'Edm.DateTimeOffset', 'Edm.Date'].includes(edm)) return looseItems(body);
  return jsonItems(body, refuse);
}
function assertCommas(parts, refuse) {
  parts.forEach((part, index) => {
    const previous = parts[index - 1];
    if (part === ',' ? previous === undefined || previous === ',' || index === parts.length - 1 : false)
      refuse(COMMA_FOUND);
    if (part.broken || (part !== ',' && previous !== undefined && previous !== ',')) refuse(COMMA_EXPECTED);
  });
}
// Refuse an item that does not fit the column type.
function refuseItem(item, edm, refuse) {
  if (item.text !== undefined && ['Edm.Decimal', 'Edm.Int64'].includes(edm))
    refuse(
      `Cannot convert a value to target type '${edm}' because of conflict between input format string/number and parameter 'IEEE754Compatible' false/true.`,
    );
  let shown = item.text ?? item.shown ?? String(item.value);
  if (typeof item.value === 'boolean') shown = item.value ? 'True' : 'False';
  refuse(`Cannot convert the literal '${shown}' to the expected type '${edm}'.`);
}

// A duration: days, then a time part after T. Days taken as far as they go leave no digit the time part could start with.
const DURATION_DAYS = /^-?P(?=\d|T\d)(?:\d+D)?/;
const DURATION_TIME = /^T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d+)?S)?$/;
export function isDuration(value) {
  const days = DURATION_DAYS.exec(value);
  if (!days) return false;
  const time = value.slice(days[0].length);
  return time === '' || DURATION_TIME.test(time);
}
