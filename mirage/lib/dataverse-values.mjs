// Dataverse value semantics shared by the FetchXML and OData evaluators.
// Evidence for each rule is recorded in mirage/docs/dataverse-parity.md.
import { DataError } from './data-error.mjs';
import { isDateOnlyFormat } from './date-only-format.mjs';
import {
  isExactNumeric,
  numericPair,
  compareNumeric,
  formatExactNumeric,
  decimalParts,
  parseNumericLiteral,
} from './exact-numeric.mjs';
import { offsetAt, wallToUtc } from './portal-query-time-zone.mjs';
import { FISCAL_OPERATORS, fiscalCalendar, fiscalOperatorPredicate, fiscalPeriodOf } from './fiscal-calendar.mjs';
import { compileFormattedTimeZone } from './formatted-time-zone.mjs';
import { isTrackedContainer, untrackedEntries } from './state-tracking.mjs';

export const own = (obj, key) => obj != null && Object.hasOwn(obj, key);

/**
 * The logical name of the table an entity set name routes to. Tables may share a set name (the metadata Web API accepts a
 * create that reuses one); the table registered last takes it, for every kind of request (live cov7-operations
 * 1797658618437 r7-table-entity-set-name.reuse.*: read by id, list, change tracking, create and delete all address the newer
 * table). undefined when no mapping has it. The search hands no mapping out (state-tracking.mjs): a write transaction
 * would otherwise copy and compare every table's mapping.
 */
export function entitySetOwner(mappings, set) {
  const kept = entitySetOwners(mappings);
  // No set name equals NaN, which a Map would find.
  if (kept) return Number.isNaN(set) ? undefined : kept.owners.get(set);
  return untrackedEntries(mappings ?? {}).findLast(([, mapping]) => mapping?.entitySet === set)?.[0];
}

// Mappings container -> what entitySetOwners read from it last.
const keptSetOwners = new WeakMap();
/**
 * The table each entity set name of a mappings container routes to, as `{ owners, nullish }`: `owners` maps a set name
 * (undefined for a mapping without one) to the table registered last with it, `nullish` says that a member is no mapping.
 * Every request asks several times, so the answer is kept for the container. Nothing announces a change of a mapping (a
 * table is registered, removed or renamed by writing the member, in a transaction or outside one), so each call reads
 * the name and the set name of every member again, in order, and builds the answer anew when one differs: it never
 * answers from a state it did not read. null for what is not read that way, which the caller scans itself: a container
 * of a running tracking (state-tracking.mjs: reading a member would hand it out) and anything but a plain object.
 */
export function entitySetOwners(mappings) {
  if (mappings === null || typeof mappings !== 'object' || isTrackedContainer(mappings)) return null;
  const prototype = Object.getPrototypeOf(mappings);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const kept = keptSetOwners.get(mappings);
  if (kept) {
    const { names, sets } = kept;
    let at = 0;
    // The own enumerable names of a plain object, in the order of Object.entries.
    for (const name in mappings) {
      if (names[at] !== name || mappings[name]?.entitySet !== sets[at]) {
        at = -1;
        break;
      }
      at++;
    }
    if (at === names.length) return kept;
  }
  const names = [],
    sets = [],
    owners = new Map();
  let nullish = false;
  for (const [name, mapping] of Object.entries(mappings)) {
    names.push(name);
    sets.push(mapping?.entitySet);
    owners.set(mapping?.entitySet, name);
    nullish ||= mapping === null || mapping === undefined;
  }
  const built = { names, sets, owners, nullish };
  keptSetOwners.set(mappings, built);
  return built;
}

/**
 * The mapping of the table an entity set name routes to (entitySetOwner), or undefined. The mapping that a Solution gives a
 * table it only names has no logicalName of its own, so the key it is stored under gives it.
 */
export function entitySetMapping(mappings, set) {
  const owner = entitySetOwner(mappings, set);
  if (owner === undefined) return undefined;
  return mappings[owner].logicalName ? mappings[owner] : { ...mappings[owner], logicalName: owner };
}

const GUID_BODY = String.raw`[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}`;
export const GUID_PATTERN = new RegExp(`^${GUID_BODY}$`, 'i');
const DECORATED_GUID = new RegExp(String.raw`^\s*(?:\{(${GUID_BODY})\}|\((${GUID_BODY})\)|(${GUID_BODY}))\s*$`, 'i');

/** Lookup references, choice wrappers and plain values compare by their stored scalar. */
export const scalar = (value) =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value.id ?? value.value ?? value) : value;

// Column name -> the two other spellings of it: a scan asks for one name once per row, and the answer depends on the
// name alone. Names come from requests, so the kept ones are bounded.
const lookupSpellings = new Map();
const LOOKUP_SPELLINGS_KEPT = 2048;
function lookupSpelling(name) {
  let spelling = lookupSpellings.get(name);
  if (!spelling) {
    spelling = { column: /^_(.+)_value$/.exec(name)?.[1] ?? null, property: `_${name}_value` };
    if (lookupSpellings.size >= LOOKUP_SPELLINGS_KEPT) lookupSpellings.clear();
    lookupSpellings.set(name, spelling);
  }
  return spelling;
}
/** Read an own field before falling back to its logical/Web API lookup alias. */
export function lookupColumnValue(row, name) {
  if (row == null) return undefined;
  if (own(row, name)) return row[name];
  if (typeof name !== 'string') {
    const lookup = /^_(.+)_value$/.exec(name);
    if (lookup && own(row, lookup[1])) return scalar(row[lookup[1]]);
    if (!lookup && own(row, `_${name}_value`)) return row[`_${name}_value`];
    return undefined;
  }
  const { column, property } = lookupSpelling(name);
  if (column !== null) return own(row, column) ? scalar(row[column]) : undefined;
  return own(row, property) ? row[property] : undefined;
}

/**
 * guidKey for a value that is asked again and again, as the literal of a filter is once per row: the key of the last
 * text is kept. The key depends on the text alone.
 */
export function lastGuidKey() {
  let last, key;
  return (value) => {
    if (typeof value !== 'string') return guidKey(value);
    if (value !== last) {
      key = guidKey(value);
      last = value;
    }
    return key;
  };
}

const PLAIN_GUID_LENGTH = 36;
/** GUIDs compare case-insensitively with optional braces or parentheses. */
export function guidKey(value) {
  if (value == null || typeof value === 'object') return null;
  const text = String(value);
  if (text.length < PLAIN_GUID_LENGTH) return null;
  if (text.length === PLAIN_GUID_LENGTH) return GUID_PATTERN.test(text) ? text.toLowerCase() : null;
  const match = DECORATED_GUID.exec(text);
  return match ? (match[1] ?? match[2] ?? match[3]).toLowerCase() : null;
}
const isGuid = (value) => guidKey(value) != null;

const DIGITS_GUID = /^\s*([\da-f]{32})\s*$/i;
// One 0x hex group of at most `width` digits, with the spaces around it.
const hexGroup = (width) => String.raw`\s*0x([\da-f]{1,${width}})\s*`;
const HEX_GUID = new RegExp(
  String.raw`^\s*\{${hexGroup(8)},${hexGroup(4)},${hexGroup(4)},\s*\{${Array.from({ length: 8 }, () => hexGroup(2)).join(',')}\}\s*\}\s*$`,
  'i',
);
/**
 * A condition's GUID value as .NET's Guid(string) reads it: the forms guidKey reads, 32 digits without dashes, and the
 * {0x........,0x....,0x....,{0x..,...}} hex groups (live cov8-fetchxml guid-other-forms.*); null for anything else.
 */
export function conditionGuid(value) {
  const key = guidKey(value);
  if (key || value == null || typeof value === 'object') return key;
  const text = String(value);
  const digits = DIGITS_GUID.exec(text)?.[1];
  const groups = HEX_GUID.exec(text)?.slice(1);
  const sizes = [8, 4, 4, 2, 2, 2, 2, 2, 2, 2, 2];
  const hex = digits ?? groups?.map((group, index) => group.padStart(sizes[index], '0')).join('');
  if (!hex) return null;
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const DIACRITICS = /[̀-ͯ]/g;
/** English Dataverse databases use a case- and accent-insensitive (_CI_AI) collation; CASE_SENSITIVE folds nothing. */
export const CASE_SENSITIVE = 'CS_AS';
export function foldText(value, collation = 'CI_AI') {
  let text = String(value);
  if (collation === CASE_SENSITIVE) return text;
  if (!/\P{ASCII}/u.test(text)) return text.toLowerCase();
  if (!/_?AS$/i.test(collation)) text = text.normalize('NFD').replace(DIACRITICS, '').normalize('NFC');
  // The collation expands the sharp s, so 'straße' equals 'strasse' (live cov2-cross collation-sharp-s).
  return text.toLowerCase().replaceAll('ß', 'ss');
}
/**
 * Bucket key for equality under the column collation (groupby, distinct, countdistinct, TDS comparisons): text folds
 * case and accents as foldText does, a lookup or GUID is its bare lowercase id, a number its exact canonical digits
 * (so 1, 1.0 and an exact 1 agree), null, undefined and "" are one empty key. Filters use the same folding.
 */
export function equalityKey(value, collation = 'CI_AI') {
  let raw = isExactNumeric(value) ? value : scalar(value);
  if (raw == null || raw === '') return '\u0000';
  // SQL Server pads text before it compares it, so trailing spaces never tell two values apart.
  if (typeof raw === 'string') raw = trimTrailingSpaces(raw);
  if (isExactNumeric(raw) || typeof raw === 'number') {
    const parts = decimalParts(raw);
    return parts ? `n:${parts.coefficient}e${-parts.scale}` : `n:${raw}`;
  }
  if (typeof raw === 'boolean') return `b:${raw}`;
  const guid = guidKey(raw);
  if (guid) return `g:${guid}`;
  if (typeof raw === 'string') return `s:${foldText(raw, collation)}`;
  return `j:${JSON.stringify(raw)}`;
}
// A word sort: a hyphen or an apostrophe weighs only where the rest of two texts is equal, so 'o-' sorts before 'o_' (live
// cov2-cross collation-orderby).
const WORD_SORT_IGNORED = /[-']/g;
const wordSortText = (text) => (text.includes('-') || text.includes("'") ? text.replace(WORD_SORT_IGNORED, '') : text);
function compareCollated(collation, a, b) {
  const collator = textCollator(collation);
  const [left, right] = [wordSortText(a), wordSortText(b)];
  return collator.compare(left, right) || (left === a && right === b ? 0 : collator.compare(a, b));
}
const collators = new Map();
function textCollator(collation = 'CI_AI') {
  if (!collators.has(collation))
    collators.set(
      collation,
      new Intl.Collator('en', {
        sensitivity: /_?AS$/i.test(collation) ? 'accent' : 'base',
      }),
    );
  return collators.get(collation);
}

const TYPE_KINDS = {
  nvarchar: 'string',
  string: 'string',
  text: 'string',
  entityname: 'string',
  memo: 'string',
  ntext: 'string',
  textarea: 'string',
  email: 'string',
  int: 'integer',
  integer: 'integer',
  bigint: 'integer',
  number: 'number',
  decimal: 'decimal',
  float: 'double',
  double: 'double',
  money: 'money',
  bit: 'boolean',
  boolean: 'boolean',
  twooptions: 'boolean',
  datetime: 'datetime',
  date: 'datetime',
  picklist: 'choice',
  state: 'choice',
  status: 'choice',
  choice: 'choice',
  optionset: 'choice',
  multiselectpicklist: 'multichoice',
  lookup: 'lookup',
  customer: 'lookup',
  owner: 'lookup',
  partylist: 'partylist',
  uniqueidentifier: 'guid',
  primarykey: 'guid',
  image: 'file',
  file: 'file',
  virtual: 'virtual',
};

/** Normalise imported Entity.xml/explicit schema field types into evaluator kinds. */
export function fieldKind(definition) {
  if (!definition) return null;
  const raw = String(definition.dataverseType ?? definition.type ?? '').toLowerCase();
  const kind = TYPE_KINDS[raw] ?? null;
  if (kind === 'number' && Array.isArray(definition.options)) return 'choice';
  return kind;
}
/**
 * Whether the Web API reads a column as the lookup property `_name_value`: a lookup, or a column without a type that a
 * single-valued relationship reads. A uniqueidentifier column keeps its own name whatever relationship reads it (Learn,
 * Web API appointment EntityType: seriesid and stageid are Edm.Guid properties, not lookup properties).
 */
export function isLookupProperty(mapping, name, definition) {
  const kind = fieldKind(definition);
  if (kind === 'lookup' || kind === 'guid') return kind === 'lookup';
  return Object.values(mapping.relationships ?? {}).some((rel) => rel.many === false && rel.from === name);
}
/** The type of a managed property column, and the types of its members. */
export const MANAGED_TYPE = 'Microsoft.Dynamics.CRM.BooleanManagedProperty';
export const MANAGED_MEMBERS = new Map([
  ['Value', 'Edm.Boolean'],
  ['CanBeChanged', 'Edm.Boolean'],
  ['ManagedPropertyLogicalName', 'Edm.String'],
]);
export const isManagedProperty = (definition) =>
  [definition?.dataverseType, definition?.columnMetadata?.type].some(
    (type) => String(type ?? '').toLowerCase() === 'managedproperty',
  );
export function dateTimeBehavior(definition) {
  const value = definition?.dateTimeBehavior ?? definition?.behavior;
  const behavior = String(value?.Value ?? value ?? '').toLowerCase();
  return { 1: 'userlocal', 2: 'dateonly', 3: 'timezoneindependent' }[behavior] ?? behavior;
}
export function isDateOnlyField(definition) {
  const behavior = dateTimeBehavior(definition);
  // Format controls presentation, not storage. Keep the legacy format-only
  // schema usable when no behavior metadata was supplied.
  return behavior === 'dateonly' || (!behavior && isDateOnlyFormat(definition?.format));
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** Edm.Date's ISO calendar reader accepts unpadded month/day, not surrounding whitespace. */
export function portalDateOnly(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value);
  if (!match || +match[1] === 0) return null;
  const canonical = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  return parseDateValue(canonical) ? canonical : null;
}
/** Opt-in portal conversion; direct data/query date parsing remains ISO-only. */
const MONTH_FIRST_DATE =
  /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(\.\d{1,7})?)?\s*(AM|PM)?)?$/i; // NOSONAR: regex kept: a rewrite would change matches or captures
const ENGLISH_MONTHS = new Map(
  [
    'january',
    'february',
    'march',
    'april',
    'may',
    'june',
    'july',
    'august',
    'september',
    'october',
    'november',
    'december',
  ].flatMap((name, index) => [
    [name, index + 1],
    [name.slice(0, 3), index + 1],
  ]),
);
/* NOSONAR */ export function portalMonthFirstDate(value, { twoDigitYearMax = 2049 } = {}) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const named = /^([a-z]+)\s+(\d{1,2}),?\s+(\d{4})(.*)$/i.exec(trimmed);
  const text = named ? namedMonthDate(named) : trimmed;
  if (!text) return null;
  const match = MONTH_FIRST_DATE.exec(text);
  if (!match) return null;
  if (!Number.isInteger(twoDigitYearMax) || twoDigitYearMax < 99 || twoDigitYearMax > 9999) return null;
  let year = +match[3];
  if (match[3].length === 2) {
    year += Math.floor(twoDigitYearMax / 100) * 100;
    if (year > twoDigitYearMax) year -= 100;
  }
  if (year === 0) return null;
  let hour = +(match[4] ?? 0);
  if (match[8]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (match[8].toUpperCase() === 'PM' ? 12 : 0);
  }
  const pad = (text) => String(text).padStart(2, '0');
  const date = `${String(year).padStart(4, '0')}-${pad(match[1])}-${pad(match[2])}`;
  const result =
    match[4] === undefined ? date : `${date}T${pad(hour)}:${match[5]}:${match[6] ?? '00'}${match[7] ?? ''}Z`;
  return parseDateValue(result) ? result : null;
}

function namedMonthDate(named) {
  const month = ENGLISH_MONTHS.get(named[1].toLowerCase());
  return month ? `${month}/${named[2]}/${named[3]}${named[4]}` : null;
}

/** Preserve the posted literal separately from the parsed value used in CrmDateTime errors. */
export function dateTimeRangeError(value, parsed = parseDateValue(value)) {
  const year = parsed ? new Date(parsed.ms).getUTCFullYear() : null;
  const belowMinimum = parsed && year < 1753;
  return new DataError(
    `The date-time format for ${value} is invalid, or value is outside the supported range.`,
    400,
    'InvalidDateTime',
    {
      innerCode: '0x80040239',
      failedDateConversion: !parsed,
      ...(belowMinimum
        ? {
            dateTimeBelowMinimum: true,
            dateTimeActual: year < 1 ? '01/01/0001 00:00:00' : formatDotNetDate(parsed.ms, 'MM/dd/yyyy HH:mm:ss', 0),
          }
        : {}),
    },
  );
}
const ISO_DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,7}))?)?(Z|[+-]\d{2}:?\d{2})?$/i; // NOSONAR: regex kept: a rewrite would change matches or captures

// Date.UTC treats years 0–99 as 1900–1999. Date text must retain its literal
// year so the caller can enforce the source/platform supported date range.
function calendarUtc(year, month, day, hour = 0, minute = 0, second = 0, millisecond = 0) {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, second, millisecond);
  return date.getTime();
}

const matchesCalendar = (ms, match) => {
  const date = new Date(ms);
  return date.getUTCFullYear() === +match[1] && date.getUTCMonth() === +match[2] - 1 && date.getUTCDate() === +match[3];
};

/**
 * Parse stored or literal date/time values. Values without a zone are UTC,
 * matching Dataverse storage; date-only values represent local midnight.
 */
/* NOSONAR */ export function parseDateValue(value, { timeZoneOffsetMinutes = 0 } = {}) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : { ms: value.getTime(), dateOnly: false };
  const text = String(scalar(value)).trim();
  let match = ISO_DATE.exec(text);
  if (match) {
    if (+match[2] < 1 || +match[2] > 12 || +match[3] < 1 || +match[3] > 31) return null;
    const ms = calendarUtc(+match[1], +match[2] - 1, +match[3]);
    if (!matchesCalendar(ms, match)) return null;
    return { ms: wallToUtc(ms, timeZoneOffsetMinutes), dateOnly: true };
  }
  match = ISO_DATETIME.exec(text);
  if (!match) return null;
  // Date.UTC normalizes overflowing calendar/clock components. Dataverse's
  // payload reader rejects them instead of silently moving to another instant.
  if (!validDateTimeParts(match)) return null;
  const zone = match[8];
  if (!validDateTimeZone(zone)) return null;
  const fraction = Number(`0.${match[7] ?? '0'}`) * 1000;
  let ms = calendarUtc(
    +match[1],
    +match[2] - 1,
    +match[3],
    +match[4],
    +match[5],
    +(match[6] ?? 0),
    Math.trunc(fraction),
  );
  if (!matchesCalendar(ms, match)) return null;
  if (zone && zone.toUpperCase() !== 'Z') {
    const sign = zone.startsWith('-') ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    ms -= sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2))) * 60000;
  }
  return { ms, dateOnly: false };
}
function validDateTimeParts(match) {
  return !(
    +match[2] < 1 ||
    +match[2] > 12 ||
    +match[3] < 1 ||
    +match[3] > 31 ||
    +match[4] > 23 ||
    +match[5] > 59 ||
    +(match[6] ?? 0) > 59
  );
}
function validDateTimeZone(zone) {
  if (!zone || zone.toUpperCase() === 'Z') return true;
  const digits = zone.slice(1).replace(':', '');
  const hours = Number(digits.slice(0, 2)),
    minutes = Number(digits.slice(2));
  return !(hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0));
}
export const looksLikeDate = (value) =>
  typeof value === 'string' && (ISO_DATE.test(value.trim()) || ISO_DATETIME.test(value.trim()));

/** Dataverse Web API returns UTC instants with second precision. */
export function isoUtc(ms, { dateOnly = false, timeZoneOffsetMinutes = 0 } = {}) {
  const date = new Date(dateOnly ? ms + offsetAt(timeZoneOffsetMinutes, ms) * 60000 : ms);
  const iso = date.toISOString();
  return dateOnly ? iso.slice(0, 10) : iso.replace(/\.\d{3}Z$/, 'Z');
}

// A raw value is the text .NET writes for it: a moment in the invariant culture, a boolean capitalized, a decimal at its scale.
export function rawText(value, type) {
  if (type === 'Boolean' || typeof value === 'boolean') return value ? 'True' : 'False';
  if (type === 'DateTimeOffset') return invariantMoment(value);
  if (isExactNumeric(value)) return type === 'Double' ? String(Number(value.value)) : (value.lexeme ?? value.value);
  return String(value);
}
/** The invariant text of a UTC moment: `12/17/2026 6:17:41 AM +00:00`. */
function invariantMoment(text) {
  const at = new Date(text);
  const two = (number) => String(number).padStart(2, '0');
  const hours = at.getUTCHours();
  const clock = `${hours % 12 || 12}:${two(at.getUTCMinutes())}:${two(at.getUTCSeconds())} ${hours < 12 ? 'AM' : 'PM'}`;
  return `${at.getUTCMonth() + 1}/${at.getUTCDate()}/${at.getUTCFullYear()} ${clock} +00:00`;
}

/** SQL Server orders uniqueidentifier values by byte groups 10-15, 8-9, 6-7, 4-5, 0-3. */
export function sqlGuidSortKey(value) {
  const id = guidKey(value);
  if (!id) return null;
  return (
    id.slice(24, 36) +
    id.slice(19, 23) +
    id.slice(16, 18) +
    id.slice(14, 16) +
    id.slice(11, 13) +
    id.slice(9, 11) +
    id.slice(6, 8) +
    id.slice(4, 6) +
    id.slice(2, 4) +
    id.slice(0, 2)
  );
}

const booleanLiteral = (value) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes'].includes(text)) return true;
  if (['0', 'false', 'no'].includes(text)) return false;
  return null;
};

// SQL Server pads text before it compares it: trailing spaces count in LIKE only.
export const padless = (value) => trimTrailingSpaces(String(value));

// The text without its trailing U+0020 spaces (other white space stays), as a linear scan.
function trimTrailingSpaces(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] === ' ') end -= 1;
  return text.slice(0, end);
}

const NUMERIC_KINDS = new Set(['integer', 'decimal', 'double', 'money', 'number', 'choice']);
/**
 * Whether a column of this kind can hold the value (after scalar(), so a choice wrapper counts as its value and an exact
 * numeric as its text). A numeric column holds a number or text; a two-option column a boolean, 0, 1 or text. Text is
 * read by the comparison itself. A column of another kind, or of none, is not checked. A stored value that its column
 * cannot hold (a boolean, a list or an object in a decimal column) compares with nothing, as text that is no number does.
 */
export function heldByColumn(kind, value) {
  const type = typeof value;
  if (type === 'string') return true;
  if (kind === 'boolean') return type === 'boolean' || value === 0 || value === 1;
  return type === 'number' || type === 'bigint' || !NUMERIC_KINDS.has(kind);
}
/**
 * Whether the stored value of a column is no value. A numeric or a two-option column holds no empty text and no empty
 * list: every condition reads one as null (heldByColumn names the columns that are checked).
 */
export function withoutValue(kind, value) {
  if (value == null) return true;
  if (kind !== 'boolean' && !NUMERIC_KINDS.has(kind)) return false;
  return value === '' || (Array.isArray(value) && value.length === 0);
}
// Whether text spells a number, as a comparison of a column of this kind with a number reads it. The text is a stored
// value, not a literal of the request: text that the exact representation refuses (decimalParts: longer than its bound,
// or an exponent beyond it) is not refused here. It stays text that only a comparison with an exact number reads.
function spellsNumber(text, kind) {
  if (kind !== 'decimal' && kind !== 'money') return text.trim() !== '' && Number.isFinite(Number(text));
  try {
    return decimalParts(text) != null;
  } catch {
    return true;
  }
}
/**
 * Whether a stored value is text that only its column's type reads: the text of a two-option column, which spells an
 * answer or nothing, and text of a numeric column that spells no number and so compares with nothing. An exact numeric
 * and the text of a number are none.
 */
export function isColumnText(kind, raw) {
  const value = scalar(raw);
  if (typeof value !== 'string' || isExactNumeric(raw)) return false;
  return kind === 'boolean' || (NUMERIC_KINDS.has(kind) && !spellsNumber(value, kind));
}
const answerText = (value, raw, columnKind) =>
  columnKind === 'boolean' && typeof value === 'string' && !isExactNumeric(raw) ? booleanLiteral(value) : value;
/**
 * The boolean that an operand is where it meets one. Text of a numeric column that spells no number ("true", "yes")
 * compares with nothing, as it does where it meets a number; an exact numeric and the text of a number are read as text.
 */
function booleanOperand(value, raw, columnKind) {
  return isColumnText(columnKind, raw) && columnKind !== 'boolean' ? null : booleanLiteral(value);
}

/**
 * Coerce a condition literal and stored value into one comparable domain.
 * Returns { kind, x, y } or null when the values are not comparable.
 * storedColumnKind and literalColumnKind are the kinds of the columns that the operands were read from, null for an operand
 * that is no column's value: a column's value is comparable only when its column can hold it (heldByColumn). The first
 * operand is the value of a column of `kind` unless the caller says otherwise; a literal of a request is read as before.
 */
function coercePair(
  stored,
  literal,
  {
    kind,
    collation,
    timeZoneOffsetMinutes,
    storedGuidKey,
    literalGuidKey,
    storedDecimalParts,
    literalDecimalParts,
    storedColumnKind = kind,
    literalColumnKind = null,
  } = {},
) {
  const x = scalar(stored);
  const y = scalar(literal);
  if (x == null || y == null || !heldByColumn(storedColumnKind, x) || !heldByColumn(literalColumnKind, y)) return null;
  const numeric = () => {
    // The text of a two-option column is the answer it spells, and text that spells none compares with nothing.
    const answerX = answerText(x, stored, storedColumnKind),
      answerY = answerText(y, literal, literalColumnKind);
    if (answerX === null || answerY === null) return null;
    if (typeof answerX === 'boolean' || typeof answerY === 'boolean') return boolean();
    if (
      ['decimal', 'money'].includes(kind) ||
      (kind !== 'double' && (isExactNumeric(stored) || isExactNumeric(literal)))
    ) {
      // A caller that compares one value with many gives its own decimalParts for that side (lastDecimalParts).
      const pair = numericPair(x, y, storedDecimalParts, literalDecimalParts);
      return pair ? { kind: 'exact-number', ...pair } : null;
    }
    const a = Number(x),
      b = Number(y);
    return Number.isFinite(a) && Number.isFinite(b) && String(x).trim() !== '' && String(y).trim() !== ''
      ? { kind: 'number', x: a, y: b }
      : null;
  };
  const boolean = () => {
    const a = booleanOperand(x, stored, storedColumnKind),
      b = booleanOperand(y, literal, literalColumnKind);
    return a == null || b == null ? null : { kind: 'number', x: Number(a), y: Number(b) };
  };
  const date = () => {
    const a = parseDateValue(x, { timeZoneOffsetMinutes }),
      b = parseDateValue(y, { timeZoneOffsetMinutes });
    return a && b ? { kind: 'date', x: a.ms, y: b.ms } : null;
  };
  // A caller that compares one value with many gives its own guidKey for that side (lastGuidKey).
  const guid = () => ({
    kind: 'guid',
    x: (storedGuidKey ?? guidKey)(x) ?? foldText(x, collation),
    y: (literalGuidKey ?? guidKey)(y) ?? foldText(y, collation),
  });
  const text = () => {
    // A decorated GUID literal still matches an undecorated stored identifier.
    const gx = guidKey(x),
      gy = guidKey(y);
    if (gx && gy) return { kind: 'guid', x: gx, y: gy };
    return { kind: 'string', x: foldText(padless(x), collation), y: foldText(padless(y), collation) };
  };
  switch (kind === 'lookup' ? 'guid' : kind) {
    case 'integer':
    case 'decimal':
    case 'double':
    case 'money':
    case 'number':
    case 'choice':
      return numeric();
    case 'boolean':
      return boolean();
    case 'datetime':
      return date();
    case 'guid':
      return guid();
    case 'string':
      return text();
    default:
      if (isExactNumeric(stored) || isExactNumeric(literal)) return numeric();
      if (typeof x === 'boolean') return boolean();
      if (typeof x === 'number') return numeric() ?? text();
      if (isGuid(x) && isGuid(y)) return guid();
      if (looksLikeDate(x) && looksLikeDate(y)) return date();
      return text();
  }
}

/** The options a multi-select choice column holds, as the database keeps them: each one once, in ascending order. */
export function choiceOptions(value) {
  const raw = scalar(value);
  if (raw == null || raw === '') return [];
  const items = Array.isArray(raw) ? raw.map((item) => scalar(item)) : String(raw).split(/[,;]/);
  const numbers = items.filter((item) => String(item).trim() !== '').map(Number);
  return [...new Set(numbers)].sort((a, b) => a - b);
}

/**
 * A list of string literals compared with a text column, as in coercePair's text comparison.
 * Keep both spellings: a decorated GUID matches its bare id, but a non-GUID that folds to a
 * GUID (such as an accented letter) compares as text even against a GUID.
 */
export function textListMatcher(values, collation) {
  const key = (value) => foldText(padless(value), collation);
  const keys = new Set(values.map(key));
  const ids = new Set(values.map(guidKey).filter(Boolean));
  return (value) => {
    const raw = scalar(value);
    return raw != null && (keys.has(key(raw)) || ids.has(guidKey(raw)));
  };
}

/** Equality under Dataverse collation, GUID and numeric coercions. */
export function valuesEqual(stored, literal, options) {
  const pair = coercePair(stored, literal, options);
  return pair ? pair.x === pair.y : false;
}
/** Ordering comparison for gt/ge/lt/le; NaN when not comparable. */
export function compareForFilter(stored, literal, options = {}) {
  const pair = coercePair(stored, literal, options);
  if (!pair) return Number.NaN;
  if (pair.kind === 'string')
    return compareCollated(options.collation, padless(scalar(stored)), padless(scalar(literal)));
  if (pair.kind === 'guid') {
    const x = sqlGuidSortKey(pair.x) ?? pair.x,
      y = sqlGuidSortKey(pair.y) ?? pair.y;
    if (x === y) return 0;
    return x < y ? -1 : 1;
  }
  if (pair.x < pair.y) return -1;
  if (pair.x > pair.y) return 1;
  return 0;
}

// Static $filter operand typing (Dataverse Web API): the EDM type a column reads as, and the family
// (text, number, boolean, datetime) that decides whether a comparison can ever match. Guid and
// lookup operands are not checked, so they return null.
const EDM_COLUMN = new Map([
  ...['nvarchar', 'string', 'text', 'memo', 'ntext', 'textarea', 'email', 'entityname'].map((t) => [t, 'Edm.String']),
  ...['int', 'integer', 'picklist', 'state', 'status', 'choice', 'optionset'].map((t) => [t, 'Edm.Int32']),
  ['bigint', 'Edm.Int64'],
  ...['decimal', 'money'].map((t) => [t, 'Edm.Decimal']),
  ...['float', 'double'].map((t) => [t, 'Edm.Double']),
  ...['bit', 'boolean', 'twooptions'].map((t) => [t, 'Edm.Boolean']),
  ...['datetime', 'date'].map((t) => [t, 'Edm.DateTimeOffset']),
  ['uniqueidentifier', 'Edm.Guid'],
  ['primarykey', 'Edm.Guid'],
]);
const EDM_FAMILY = new Map([
  ['Edm.String', 'text'],
  ['Edm.Int32', 'number'],
  ['Edm.Int64', 'number'],
  ['Edm.Decimal', 'number'],
  ['Edm.Double', 'number'],
  ['Edm.Single', 'number'],
  ['Edm.Boolean', 'boolean'],
  ['Edm.DateTimeOffset', 'datetime'],
  ['Edm.Date', 'datetime'],
]);
export const edmFamily = (edm) => EDM_FAMILY.get(edm) ?? null;
export function edmOfColumn(definition) {
  const raw = String(definition?.dataverseType ?? definition?.type ?? '').toLowerCase();
  const edm = EDM_COLUMN.get(raw) ?? null;
  // A DateOnly column (behaviour, or format when no behaviour is declared) reads as Edm.Date, not DateTimeOffset.
  if (
    edm === 'Edm.DateTimeOffset' &&
    (isDateOnlyField(definition) || /^dateonly$/i.test(String(definition?.format ?? '')))
  )
    return 'Edm.Date';
  return edm;
}
/** EDM type of a parsed literal node (kind string|number|boolean|datetime|guid|null; number nodes carry raw text). */
export function edmOfLiteral(literal) {
  switch (literal?.kind) {
    case 'string':
      return 'Edm.String';
    case 'boolean':
      return 'Edm.Boolean';
    case 'datetime':
      return String(literal.value).includes('T') ? 'Edm.DateTimeOffset' : 'Edm.Date';
    case 'guid':
      return 'Edm.Guid';
    case 'number': {
      const raw = String(literal.raw ?? literal.value);
      if (/[fF]$/.test(raw)) return 'Edm.Single';
      if (/[dDeE]/.test(raw)) return 'Edm.Double';
      if (/[mM]$|\./.test(raw)) return 'Edm.Decimal';
      if (/[lL]$/.test(raw) || Math.abs(Number(raw.replace(/[lL]$/, ''))) > 2147483647) return 'Edm.Int64';
      return 'Edm.Int32';
    }
    default:
      return null;
  }
}

const choiceLabelOf = (definition, value) =>
  Array.isArray(definition?.options)
    ? definition.options.find((option) => Number(option.value) === Number(value))?.label
    : undefined;

// A text sort key with what it compares as: its text without trailing spaces, and that text as a word sort reads it
// (compareCollated). A sort compares each key many times, and both depend on the text alone, so the key holds them from
// the start. The symbols keep them out of what a key is written and copied as.
const SORT_TEXT = Symbol('sort text'),
  SORT_WORD = Symbol('sort word');
function textSortKey(v) {
  const text = trimTrailingSpaces(v);
  return { t: 's', v, [SORT_TEXT]: text, [SORT_WORD]: wordSortText(text) };
}
/**
 * Sort keys follow Dataverse ordering: lookups by the related primary name,
 * choices by label (unless raw ordering is requested), GUIDs in SQL Server
 * uniqueidentifier order, and nulls first in ascending order.
 */
export function makeSortKey(value, { definition, rawChoice = false, lookupName, timeZoneOffsetMinutes = 0 } = {}) {
  if (value == null) return null;
  const kind = fieldKind(definition);
  if (isExactNumeric(value)) return { t: 'n', v: value };
  if (
    ['integer', 'decimal', 'money', 'double', 'number'].includes(kind) &&
    typeof value === 'string' &&
    decimalParts(value)
  )
    return { t: 'n', v: parseNumericLiteral(value) };
  if (typeof value === 'object' && !Array.isArray(value))
    return objectSortKey(value, definition, rawChoice, lookupName);
  return primitiveSortKey(value, kind, definition, rawChoice, lookupName, timeZoneOffsetMinutes);
}

function primitiveSortKey(value, kind, definition, rawChoice, lookupName, timeZoneOffsetMinutes) {
  if (kind === 'choice' && !rawChoice) {
    const label = choiceLabelOf(definition, value);
    if (label != null) return textSortKey(String(label));
  }
  if (kind === 'lookup' && lookupName) {
    const name = lookupName({ id: value });
    if (name != null) return textSortKey(String(name));
  }
  if (typeof value === 'number') return { t: 'n', v: value };
  if (typeof value === 'boolean') return { t: 'n', v: Number(value) };
  if (kind === 'string') return textSortKey(String(value));
  const guid = sqlGuidSortKey(value);
  if (guid) return { t: 'g', v: guid };
  if (kind === 'datetime' || looksLikeDate(value)) {
    const parsed = parseDateValue(value, { timeZoneOffsetMinutes });
    if (parsed) return { t: 'n', v: parsed.ms };
  }
  return textSortKey(String(value));
}
function objectSortKey(value, definition, rawChoice, lookupName) {
  if (own(value, 'id')) {
    const name = lookupName ? lookupName(value) : value.name;
    if (name != null) return textSortKey(String(name));
    return { t: 'g', v: sqlGuidSortKey(value.id) ?? String(value.id) };
  }
  if (!own(value, 'value')) return textSortKey(JSON.stringify(value));
  if (!rawChoice) {
    const label = value.label ?? choiceLabelOf(definition, value.value);
    if (label != null) return textSortKey(String(label));
  }
  const number = Number(value.value);
  return Number.isFinite(number) ? { t: 'n', v: number } : textSortKey(String(value.value));
}
export function compareSortKeys(a, b, collation = 'CI_AI') {
  if (a == null || b == null) return compareNullSortKeys(a, b);
  if (a.t === b.t) return compareMatchingSortKeys(a, b, collation);
  return a.t < b.t ? -1 : 1;
}
function compareNullSortKeys(a, b) {
  if (a == null) {
    if (b == null) return 0;
    return -1;
  }
  return 1;
}
function compareMatchingSortKeys(a, b, collation) {
  // SQL Server pads text before it compares it: 'ALPHA ' sorts with 'alpha' (live q17 order.5). A key made here holds
  // both texts (textSortKey); one read from a paging cookie does not, and they are read from its text.
  if (a.t === 's') {
    const x = a[SORT_TEXT] ?? trimTrailingSpaces(a.v),
      y = b[SORT_TEXT] ?? trimTrailingSpaces(b.v),
      left = a[SORT_WORD] ?? wordSortText(x),
      right = b[SORT_WORD] ?? wordSortText(y),
      collator = textCollator(collation);
    return collator.compare(left, right) || (left === x && right === y ? 0 : collator.compare(x, y));
  }
  if (a.t === 'n' && (isExactNumeric(a.v) || isExactNumeric(b.v))) return compareNumeric(a.v, b.v);
  if (a.v < b.v) return -1;
  if (a.v > b.v) return 1;
  return 0;
}

/** SQL LIKE pattern (%, _, [set], [^set], [%] literals) as an anchored matcher. */
export function likeMatcher(pattern, collation = 'CI_AI') {
  const tokens = likeTokens(foldText(pattern ?? '', collation), { brackets: 'matcher' });
  if (tokens === null) return () => false;
  const matches = literalLike(tokens) ?? ((text) => likeTokensMatch(tokens, text));
  return (value) => value != null && matches(foldText(scalar(value), collation));
}

// A single literal surrounded by optional % wildcards covers the common text filters. Inspect
// the parsed tokens so character classes and internal wildcards keep the full LIKE semantics.
function literalLike(tokens) {
  const leading = tokens[0] === LIKE_ANY;
  const trailing = tokens.at(-1) === LIKE_ANY;
  const middle = tokens.slice(leading ? 1 : 0, trailing ? -1 : undefined);
  if (!middle.every((token) => token.char !== undefined)) return null;
  const literal = middle.map((token) => token.char).join('');
  if (leading && trailing) return (text) => text.includes(literal);
  if (leading) return (text) => text.endsWith(literal);
  if (trailing) return (text) => text.startsWith(literal);
  return (text) => text === literal;
}

const LIKE_ANY = { any: true };
const LIKE_ONE = { one: true };
// Every reader of a pattern [ returns one of these shapes: a set with its source and closing index, or a kind.
const SET_LITERAL = { kind: 'literal' };
const SET_INVALID = { kind: 'invalid' };
const identityFold = (text) => text;
const escapeLikeChar = (char) => char.replace(/[.*+?^${}()|[\]\\/-]/g, String.raw`\$&`);

/**
 * Compiles a LIKE pattern into tokens: { any: true } for a run of %, { one: true } for _, { test(char) } for a
 * [set], and { char } for a literal. `escape` (one character or null) makes the next pattern character literal.
 * `fold` maps each literal and set member (it may expand one character into several). `ignoreCase` compares
 * literals and sets as a case-insensitive regular expression does. `brackets` selects where [ opens a set:
 * 'sql' (a ] at least two units later), 'matcher' (always; an empty set never matches) or 'pattern' (as 'sql',
 * with [^] matching any character). Returns null when the pattern can never match.
 */
export function likeTokens(pattern, { escape = null, fold = identityFold, ignoreCase = false, brackets = 'sql' } = {}) {
  const options = { escape, fold, ignoreCase, brackets };
  const tokens = [];
  let i = 0;
  while (i < pattern.length) {
    const element = likeElementAt(pattern, i, options);
    if (element.tokens === null) return null;
    for (const token of element.tokens) {
      if (token !== LIKE_ANY || tokens.at(-1) !== LIKE_ANY) tokens.push(token);
    }
    i = element.next;
  }
  return tokens;
}

// The pattern element at index i: its tokens (null when the pattern is invalid there) and the index after it.
function likeElementAt(pattern, i, options) {
  const { escape, fold, ignoreCase } = options;
  const c = pattern[i];
  if (escape !== null && c === escape) {
    if (i + 1 === pattern.length) return { tokens: null, next: i };
    return { tokens: literalTokens(fold(pattern[i + 1]), ignoreCase), next: i + 2 };
  }
  if (c === '%') return { tokens: [LIKE_ANY], next: i + 1 };
  if (c === '_') return { tokens: [LIKE_ONE], next: i + 1 };
  if (c === '[') return likeSetElementAt(pattern, i, options);
  return { tokens: literalTokens(fold(c), ignoreCase), next: i + 1 };
}

function likeSetElementAt(pattern, i, options) {
  const { escape, fold, ignoreCase, brackets } = options;
  const set = likeSetAt(pattern, i, escape, fold, brackets);
  if (set.kind === 'invalid') return { tokens: null, next: i };
  if (set.kind === 'literal') return { tokens: literalTokens(fold('['), ignoreCase), next: i + 1 };
  return { tokens: [{ test: caseClassTest(set.source, ignoreCase) }], next: set.end + 1 };
}

// One token per UTF-16 unit of the folded text.
function literalTokens(text, ignoreCase) {
  return text.split('').map((char) => (ignoreCase ? { test: caseClassTest(escapeLikeChar(char), true) } : { char }));
}

// Ranges are read from escaped class text: an escape is one atom, an unescaped - between two atoms is a range.
// A range whose start is above its end matches no character, so it is dropped and the other members still apply.
// Every dash that is kept is written escaped, so dropping a range cannot turn a literal dash into a range operator.
function withoutBackwardRanges(body) {
  const atoms = classAtoms(body);
  let out = '';
  let k = 0;
  while (k < atoms.length) {
    const item = classItemAt(atoms, k);
    out += item.text;
    k = item.next;
  }
  return out;
}

// Atoms of class text: an escape with its character is one atom, every other character is one atom. `unit` is the
// atom's last UTF-16 unit as a string, so two units compare by code unit value with <= .
function classAtoms(body) {
  const atoms = [];
  let k = 0;
  while (k < body.length) {
    const width = body[k] === '\\' && k + 1 < body.length ? 2 : 1;
    atoms.push({ text: body.slice(k, k + width), unit: body[k + width - 1] });
    k += width;
  }
  return atoms;
}

const keptClassText = (atom) => (atom.text === '-' ? String.raw`\-` : atom.text);

// The class text of the member that starts at atom k, and the index of the atom after it.
function classItemAt(atoms, k) {
  if (k + 2 < atoms.length && atoms[k + 1].text === '-') {
    const text = atoms[k].unit <= atoms[k + 2].unit ? `${keptClassText(atoms[k])}-${keptClassText(atoms[k + 2])}` : '';
    return { text, next: k + 3 };
  }
  return { text: keptClassText(atoms[k]), next: k + 1 };
}

function classSource(negate, body) {
  return `[${negate ? '^' : ''}${withoutBackwardRanges(body)}]`;
}

function likeSetAt(pattern, index, escape, fold, brackets) {
  const close = pattern.indexOf(']', index + 1);
  if (brackets === 'matcher') return matcherSetAt(pattern, index, close);
  if (close <= index + 1) return SET_LITERAL;
  if (brackets === 'pattern') return patternSetAt(pattern, index, close);
  return sqlSetAt(pattern, index, escape, fold);
}

function matcherSetAt(pattern, index, close) {
  // SQL Server closes an unterminated set at the end of the pattern: '%[%' is the set that holds %.
  const end = close < 0 ? pattern.length : close;
  let body = pattern.slice(index + 1, end);
  if (!body || body === '^') return SET_INVALID;
  const negate = body.length > 1 && body.startsWith('^');
  if (negate) body = body.slice(1);
  return { kind: 'set', source: classSource(negate, body.replace(/[\\\]^]/g, String.raw`\$&`)), end };
}

function patternSetAt(pattern, index, close) {
  const negate = pattern[index + 1] === '^';
  const body = pattern.slice(index + 1 + (negate ? 1 : 0), close).replace(/[\\\][]/g, String.raw`\$&`);
  return { kind: 'set', source: classSource(negate, body), end: close };
}

function sqlSetAt(pattern, index, escape, fold) {
  let end = index + 1;
  const negate = pattern[end] === '^' && escape !== '^';
  if (negate) end++;
  let set = '';
  for (; end < pattern.length && pattern[end] !== ']'; end++) {
    const escaped = escape !== null && pattern[end] === escape;
    if (escaped && ++end === pattern.length) return SET_INVALID;
    const member = fold(pattern[end]).replace(/[\\[\]^]/g, String.raw`\$&`);
    set += escaped ? member.replaceAll('-', String.raw`\-`) : member;
  }
  if (end === pattern.length || !set) return SET_INVALID;
  return { kind: 'set', source: classSource(negate, set), end };
}

const caseClassTests = new Map();
function caseClassTest(source, ignoreCase) {
  const key = `${ignoreCase ? 1 : 0}:${source}`;
  if (!caseClassTests.has(key)) {
    // ponytail: cleared when full; an LRU is the upgrade if pattern variety ever shows in profiles.
    if (caseClassTests.size >= 4096) caseClassTests.clear();
    const expression = new RegExp(`^${source}$`, ignoreCase ? 'i' : '');
    caseClassTests.set(key, (char) => expression.test(char));
  }
  return caseClassTests.get(key);
}

const likeConsumes = (token, char) => token.one === true || (token.test ? token.test(char) : token.char === char);

/**
 * Whole-string LIKE match of already folded text against tokens, in O(text length × token count) time: the last
 * % seen is the only backtrack point, so no pattern can make matching take exponential time.
 */
export function likeTokensMatch(tokens, text) {
  let t = 0;
  let p = 0;
  let starP = -1;
  let starT = 0;
  while (t < text.length) {
    const token = tokens[p];
    if (token === LIKE_ANY) {
      starP = p;
      starT = t;
      p++;
    } else if (token && likeConsumes(token, text[t])) {
      p++;
      t++;
    } else if (starP >= 0) {
      p = starP + 1;
      t = ++starT;
    } else return false;
  }
  while (p < tokens.length && tokens[p] === LIKE_ANY) p++;
  return p === tokens.length;
}

/**
 * Leftmost start at which the tokens match the rest of the text to its end, or -1. One pass keeps, for each token
 * position, the smallest start still alive; starts that reach the same position behave identically afterwards.
 */
export function likeTokensSuffixStart(tokens, text) {
  const last = tokens.length;
  let best = new Array(last + 1).fill(Infinity);
  for (let t = 0; t <= text.length; t++) {
    best[0] = Math.min(best[0], t);
    closeOverAnyRuns(tokens, best);
    if (t === text.length) return best[last] === Infinity ? -1 : best[last];
    best = stepStarts(tokens, best, text[t]);
  }
  return -1;
}

// A run of % may match nothing, so a start at a % token also reaches the token after it.
function closeOverAnyRuns(tokens, best) {
  for (let p = 0; p < tokens.length; p++) {
    if (tokens[p] === LIKE_ANY) best[p + 1] = Math.min(best[p + 1], best[p]);
  }
}

// The smallest live start at each token position after the text consumes one character.
function stepStarts(tokens, best, char) {
  const next = new Array(tokens.length + 1).fill(Infinity);
  for (let p = 0; p < tokens.length; p++) {
    if (tokens[p] === LIKE_ANY) next[p] = Math.min(next[p], best[p]);
    else if (best[p] !== Infinity && likeConsumes(tokens[p], char)) next[p + 1] = Math.min(next[p + 1], best[p]);
  }
  return next;
}

const DAY = 86400000;
const HOUR = 3600000;
export { wallToUtc };
const startOfLocalDay = (ms, offset) => {
  const local = ms + offsetAt(offset, ms) * 60000;
  return wallToUtc(local - (((local % DAY) + DAY) % DAY), offset);
};
const localParts = (ms, offset) => {
  const d = new Date(ms + offsetAt(offset, ms) * 60000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
  };
};
const localMidnight = (year, month, day, offset) => wallToUtc(Date.UTC(year, month, day), offset);
const endOfLocalDay = (ms, offset) => {
  const p = localParts(ms, offset);
  return localMidnight(p.year, p.month, p.day + 1, offset) - 1;
};
const addMonths = (ms, months, offset) => {
  const p = localParts(ms, offset);
  const time = ms - localMidnight(p.year, p.month, p.day, offset);
  const target = new Date(Date.UTC(p.year, p.month + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return localMidnight(target.getUTCFullYear(), target.getUTCMonth(), Math.min(p.day, last), offset) + time;
};

const positiveInteger = (value, operator) => {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) < 1)
    throw new DataError(`${operator} requires a positive integer value`, 400, 'InvalidQuery');
  return Number(text);
};

/**
 * Relative and calendar datetime operators return a predicate over instants.
 * `now` is supplied by the caller so one query evaluates against one clock. Fiscal
 * operators use the organisation fiscal calendar (`fiscal`: a calendar or the query
 * settings, lib/fiscal-calendar.mjs); `fiscalPeriods` is the earlier periods-per-year form.
 */
export function dateOperatorPredicate(
  operator,
  values,
  { now = Date.now(), timeZoneOffsetMinutes: offset = 0, fiscal, fiscalPeriods, dateOnly = false } = {},
) {
  if (FISCAL_OPERATORS.has(operator))
    return fiscalOperatorPredicate(operator, values, {
      now,
      offset,
      calendar: fiscalCalendar(fiscal ?? { fiscalPeriodsPerYear: fiscalPeriods }),
    });
  const parts = localParts(now, offset);
  // A DateOnly value is the midnight of its day, so a window that runs from now on starts with today's values.
  const from = dateOnly ? localMidnight(parts.year, parts.month, parts.day, offset) : now;
  const hourStart = now - ((((now + offsetAt(offset, now) * 60000) % HOUR) + HOUR) % HOUR);
  // The start of the local day k days from today (a local day can be 23 or 25 hours long under daylight saving time).
  const dayStart = (k) => localMidnight(parts.year, parts.month, parts.day + k, offset);
  const sod = dayStart(0);
  const range = (start, end) => (ms) => ms >= start && ms < end;
  const upTo = (start, end) => (ms) => ms >= start && ms <= end;
  const n = () => positiveInteger(values[0], operator);
  const weekStart = dayStart(-parts.weekday);
  const monthStart = localMidnight(parts.year, parts.month, 1, offset);
  const yearStart = localMidnight(parts.year, 0, 1, offset);
  switch (operator) {
    case 'today':
      return range(sod, dayStart(1));
    case 'yesterday':
      return range(dayStart(-1), sod);
    case 'tomorrow':
      return range(dayStart(1), dayStart(2));
    case 'last-seven-days':
      return upTo(dayStart(-7), now);
    case 'next-seven-days':
      return upTo(from, dayStart(8) - 1);
    case 'last-x-hours':
      return upTo(hourStart - n() * HOUR, now);
    case 'next-x-hours':
      return upTo(now, hourStart + (n() + 1) * HOUR - 1);
    case 'last-x-days':
      return upTo(dayStart(-n()), now);
    case 'next-x-days':
      return upTo(from, dayStart(n() + 1) - 1);
    case 'last-x-weeks':
      return upTo(dayStart(-7 * n()), now);
    case 'next-x-weeks':
      return upTo(from, dayStart(7 * n() + 1) - 1);
    case 'last-x-months':
      return upTo(addMonths(sod, -n(), offset), now);
    case 'next-x-months':
      return upTo(from, endOfLocalDay(addMonths(sod, n(), offset), offset));
    case 'last-x-years':
      return upTo(addMonths(sod, -12 * n(), offset), now);
    case 'next-x-years':
      return upTo(from, endOfLocalDay(addMonths(sod, 12 * n(), offset), offset));
    case 'olderthan-x-minutes':
      return (
        (limit) => (ms) =>
          ms < limit
      )(now - n() * 60000);
    case 'olderthan-x-hours':
      return (
        (limit) => (ms) =>
          ms < limit
      )(now - n() * 3600000);
    case 'olderthan-x-days':
      return (
        (limit) => (ms) =>
          ms < limit
      )(dayStart(-n()));
    case 'olderthan-x-weeks':
      return (
        (limit) => (ms) =>
          ms < limit
      )(dayStart(-7 * n()));
    case 'olderthan-x-months':
      return (
        (limit) => (ms) =>
          ms < limit
      )(addMonths(sod, -n(), offset));
    case 'olderthan-x-years':
      return (
        (limit) => (ms) =>
          ms < limit
      )(addMonths(sod, -12 * n(), offset));
    case 'this-week':
      return range(weekStart, dayStart(7 - parts.weekday));
    case 'last-week':
      return range(dayStart(-7 - parts.weekday), weekStart);
    case 'next-week':
      return range(dayStart(7 - parts.weekday), dayStart(14 - parts.weekday));
    case 'this-month':
      return range(monthStart, addMonths(monthStart, 1, offset));
    case 'last-month':
      return range(addMonths(monthStart, -1, offset), monthStart);
    case 'next-month':
      return range(addMonths(monthStart, 1, offset), addMonths(monthStart, 2, offset));
    case 'this-year':
      return range(yearStart, localMidnight(parts.year + 1, 0, 1, offset));
    case 'last-year':
      return range(localMidnight(parts.year - 1, 0, 1, offset), yearStart);
    case 'next-year':
      return range(localMidnight(parts.year + 1, 0, 1, offset), localMidnight(parts.year + 2, 0, 1, offset));
    default:
      return null;
  }
}
export const DATE_OPERATORS = new Set([
  'today',
  'yesterday',
  'tomorrow',
  'last-seven-days',
  'next-seven-days',
  'last-x-hours',
  'next-x-hours',
  'last-x-days',
  'next-x-days',
  'last-x-weeks',
  'next-x-weeks',
  'last-x-months',
  'next-x-months',
  'last-x-years',
  'next-x-years',
  'olderthan-x-minutes',
  'olderthan-x-hours',
  'olderthan-x-days',
  'olderthan-x-weeks',
  'olderthan-x-months',
  'olderthan-x-years',
  'this-week',
  'last-week',
  'next-week',
  'this-month',
  'last-month',
  'next-month',
  'this-year',
  'last-year',
  'next-year',
  'this-fiscal-year',
  'last-fiscal-year',
  'next-fiscal-year',
  'this-fiscal-period',
  'last-fiscal-period',
  'next-fiscal-period',
  'last-x-fiscal-years',
  'next-x-fiscal-years',
  'last-x-fiscal-periods',
  'next-x-fiscal-periods',
  'in-fiscal-year',
  'in-fiscal-period',
  'in-fiscal-period-and-year',
  'in-or-before-fiscal-period-and-year',
  'in-or-after-fiscal-period-and-year',
]);
/** Operators that need hour/minute precision cannot target DateOnly columns. */
export const TIME_PRECISION_OPERATORS = new Set([
  'last-x-hours',
  'next-x-hours',
  'olderthan-x-hours',
  'olderthan-x-minutes',
]);

/** Local calendar date (ms at local midnight) for on/on-or-before/on-or-after. */
export function localDay(value, { timeZoneOffsetMinutes = 0 } = {}) {
  const parsed = parseDateValue(value, { timeZoneOffsetMinutes });
  return parsed ? startOfLocalDay(parsed.ms, timeZoneOffsetMinutes) : null;
}

/** SQL DATEPART(week) style week number: Sunday-start weeks with January 1 in week 1. */
function weekOfYear(ms, offset = 0) {
  const p = localParts(ms, offset);
  const jan1 = new Date(Date.UTC(p.year, 0, 1));
  const dayOfYear = Math.floor((Date.UTC(p.year, p.month, p.day) - jan1.getTime()) / DAY);
  return Math.floor((dayOfYear + jan1.getUTCDay()) / 7) + 1;
}
export function dateGroupValue(value, grouping, { timeZoneOffsetMinutes = 0, fiscal, fiscalPeriods } = {}) {
  const parsed = parseDateValue(value, { timeZoneOffsetMinutes });
  if (!parsed) return null;
  const p = localParts(parsed.ms, timeZoneOffsetMinutes);
  switch (grouping) {
    case 'day':
      return p.day;
    case 'week':
      return weekOfYear(parsed.ms, timeZoneOffsetMinutes);
    case 'month':
      return p.month + 1;
    case 'quarter':
      return Math.floor(p.month / 3) + 1;
    case 'year':
      return p.year;
    case 'fiscal-period':
    case 'fiscal-year': {
      const calendar = fiscalCalendar(fiscal ?? { fiscalPeriodsPerYear: fiscalPeriods });
      const at = fiscalPeriodOf(calendar, parsed.ms, timeZoneOffsetMinutes);
      return grouping === 'fiscal-period' ? at.period : at.year;
    }
    default:
      throw new DataError(`Unsupported FetchXML dategrouping ${grouping}`, 400, 'UnsupportedQuery');
  }
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const STANDARD_FORMATS = {
  d: 'M/d/yyyy',
  D: 'dddd, MMMM d, yyyy',
  t: 'h:mm tt',
  T: 'h:mm:ss tt',
  g: 'M/d/yyyy h:mm tt',
  G: 'M/d/yyyy h:mm:ss tt',
  f: 'dddd, MMMM d, yyyy h:mm tt',
  F: 'dddd, MMMM d, yyyy h:mm:ss tt',
};
/** .NET custom date and time format strings (the subset used by site settings). */
export function formatDotNetDate(ms, format, offset = 0) {
  const pattern = STANDARD_FORMATS[format] ?? format;
  const d = new Date(ms + offset * 60000);
  const values = {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    millisecond: d.getUTCMilliseconds(),
  };
  const pad = (value, width) => String(value).padStart(width, '0');
  let out = '';
  for (let i = 0; i < pattern.length;) {
    const c = pattern[i];
    if (c === "'" || c === '"') {
      const quoted = quotedFormatText(pattern, i, c);
      out += quoted.text;
      i = quoted.next;
      continue;
    }
    if (c === '\\') {
      out += pattern[i + 1] ?? '';
      i += 2;
      continue;
    }
    let run = 1;
    while (pattern[i + run] === c) run++;
    out += formatDateToken(c, run, values, pad);
    i += run;
  }
  return out;
}

function quotedFormatText(pattern, index, quote) {
  const end = pattern.indexOf(quote, index + 1);
  return {
    text: pattern.slice(index + 1, end < 0 ? pattern.length : end),
    next: end < 0 ? pattern.length : end + 1,
  };
}

function formatDateToken(c, run, values, pad) {
  const h12 = values.hour % 12 || 12;
  switch (c) {
    case 'y':
      return run <= 2 ? pad(values.year % 100, run) : pad(values.year, run);
    case 'M':
      if (run >= 4) return MONTHS[values.month - 1];
      if (run === 3) return MONTHS[values.month - 1].slice(0, 3);
      return pad(values.month, run);
    case 'd':
      if (run >= 4) return DAYS[values.weekday];
      if (run === 3) return DAYS[values.weekday].slice(0, 3);
      return pad(values.day, run);
    case 'H':
      return pad(values.hour, Math.min(run, 2));
    case 'h':
      return pad(h12, Math.min(run, 2));
    case 'm':
      return pad(values.minute, Math.min(run, 2));
    case 's':
      return pad(values.second, Math.min(run, 2));
    case 'f':
    case 'F':
      return pad(values.millisecond, 3).slice(0, run);
    case 't':
      return (values.hour < 12 ? 'AM' : 'PM').slice(0, run === 1 ? 1 : 2);
    default:
      return c.repeat(run);
  }
}

const numberFormats = new Map();
export function formatNumber(value, digits) {
  let format = numberFormats.get(digits);
  if (!format) {
    format = new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    // Only the bounded set of integer precisions accepted by Intl belongs in the cache.
    if (Number.isInteger(digits)) numberFormats.set(digits, format);
  }
  return format.format(value);
}
const optionLabel = (definition, value) => choiceLabelOf(definition, value);

/** A published choice's translation or the label already selected by the metadata catalog. */
export function optionMetadataLabel(option, lcid) {
  const label = option?.Label;
  return (
    label?.LocalizedLabels?.find((item) => item.LanguageCode === Number(lcid))?.Label ??
    label?.UserLocalizedLabel?.Label
  );
}

/** Existing authored options take precedence over a column's published global binding. */
export function choiceFieldOptions(field, globalChoices, lcid) {
  if (field?.options != null) return field.options;
  if (!field?.globalOptionSet || !globalChoices) return [];
  const catalog = globalChoices(field.globalOptionSet);
  if (catalog?.OptionSetType !== 'Picklist') return [];
  return (catalog.Options ?? [])
    .filter((option) => Number.isSafeInteger(option.Value))
    .map((option) => ({ value: option.Value, label: optionMetadataLabel(option, lcid) }));
}

/**
 * Formatted values follow Dataverse's defaults for the calling user (en-US),
 * optionally overridden by explicit simulator formatting settings.
 */
export function formattedValue(value, definition, settings = {}) {
  if (value == null) return undefined;
  if (isExactNumeric(value)) return formattedExactNumeric(value, definition, settings);
  if (typeof value === 'object' && !Array.isArray(value)) {
    if (own(value, 'label') && value.label != null) return String(value.label);
    if (own(value, 'name') && own(value, 'id')) return value.name ?? undefined;
    value = scalar(value);
  }
  return formattedByKind(value, definition, settings, fieldKind(definition));
}

function formattedExactNumeric(value, definition, settings) {
  const kind = fieldKind(definition);
  let digits;
  if (kind === 'integer') digits = 0;
  else if (Number.isInteger(definition?.precision)) digits = definition.precision;
  else digits = 2;
  const text = formatExactNumeric(value, digits);
  return kind === 'money' ? moneyText(text, definition, settings) : text;
}

// Dataverse writes a negative amount in parentheses, with the currency symbol inside them.
function moneyText(text, definition, settings) {
  const symbol = settings.currencySymbol ?? definition?.currencySymbol ?? '';
  return text.startsWith('-') ? `(${symbol}${text.slice(1)})` : symbol + text;
}

/* NOSONAR */ function formattedByKind(value, definition, settings, kind) {
  switch (kind) {
    case 'choice':
      return optionLabel(definition, value);
    case 'multichoice': {
      const items = (Array.isArray(value) ? value : String(value).split(','))
        .map((item) => optionLabel(definition, item))
        .filter((label) => label != null);
      return items.length ? items.join('; ') : undefined;
    }
    case 'boolean': {
      const flag = booleanLiteral(value);
      if (flag == null) return undefined;
      return optionLabel(definition, Number(flag)) ?? (flag ? 'Yes' : 'No');
    }
    case 'integer':
      return typeof value === 'number' ? formatNumber(value, 0) : undefined;
    case 'decimal':
    case 'double': {
      if (typeof value !== 'number') return undefined;
      const digits = Number.isInteger(definition?.precision) ? definition.precision : 2;
      return formatNumber(value, digits);
    }
    case 'money': {
      if (typeof value !== 'number') return undefined;
      const digits = Number.isInteger(definition?.precision) ? definition.precision : 2;
      return moneyText(formatNumber(value, digits), definition, settings);
    }
    case 'datetime': {
      return formattedDateTime(value, definition, settings);
    }
    default:
      if (Array.isArray(definition?.options) && typeof value === 'number') return optionLabel(definition, value);
      return undefined;
  }
}

function formattedDateTime(value, definition, settings) {
  const parsed = parseDateValue(value);
  if (!parsed) return undefined;
  const behavior = dateTimeBehavior(definition);
  const dateOnly = isDateOnlyField(definition) || /^(date|dateonly)$/i.test(String(definition?.format ?? ''));
  const offsetAt = settings.timeZoneOffsetAt ?? compileFormattedTimeZone(settings.formattedValueTimeZone);
  let offset;
  if (isDateOnlyField(definition) || behavior === 'timezoneindependent') offset = 0;
  else if (offsetAt) offset = offsetAt(parsed.ms);
  else offset = Number(settings.timeZoneOffsetMinutes ?? 0);
  return formatDotNetDate(
    parsed.ms,
    dateOnly
      ? (settings.dateFormat ?? 'M/d/yyyy')
      : (settings.dateTimeFormat ?? `${settings.dateFormat ?? 'M/d/yyyy'} ${settings.timeFormat ?? 'h:mm tt'}`),
    offset,
  );
}

/**
 * Primary name column of a table: the mapping's nameColumn, the metadata
 * column flagged isPrimaryName, Dataverse's <prefix>_name convention for
 * custom and portal tables, then "name". A caller with a known standard
 * primary name can use it before the naming convention.
 */
export function primaryNameColumn(mapping, logicalName = mapping?.logicalName, defaultColumn) {
  if (mapping?.nameColumn) return mapping.nameColumn;
  for (const fields of [mapping?.fields, mapping?.fieldMetadata])
    if (fields && typeof fields === 'object')
      for (const [name, definition] of Object.entries(fields)) if (definition?.isPrimaryName) return name;
  if (defaultColumn) return defaultColumn;
  const prefix = /^([a-z][a-z0-9]*)_/i.exec(String(logicalName ?? ''))?.[1];
  return prefix ? `${prefix}_name` : 'name';
}
export function primaryNameValue(mapping, row, logicalName) {
  if (!row) return undefined;
  return row[primaryNameColumn(mapping, logicalName)] ?? row.name ?? row.fullname ?? undefined;
}

// Describe only failures for a known row and a state with exported status reasons.
export function statusReasonError(mapping, row, stateField, statusField) {
  const state = Number(row.statecode ?? 0),
    id = row[mapping.idColumn];
  const reasons = (statusField?.statuses ?? statusField?.options ?? []).filter((option) => option?.state != null);
  if (!id || !reasons.some((option) => Number(option.state) === state)) return null;
  const reason = reasons.find((option) => Number(option.value) === Number(row.statuscode));
  if (reason && Number(reason.state) === state) return null;
  const selected = (stateField?.states ?? stateField?.options ?? []).find((option) => Number(option.value) === state);
  const label = selected?.invariantName ?? selected?.label;
  if (reason && !label) return null;
  const name = mapping.dataverseMetadata?.schemaName ?? mapping.logicalName;
  const detail = reason ? ' for state code ' + name + 'State.' + label : '';
  return (
    row.statuscode + ' is not a valid status code' + detail + ' on ' + mapping.logicalName + ' with Id ' + id + '.'
  );
}

const IMAGE_PART = /^(\w+?)(id|_timestamp|_url)$/;
/** The image column a part (`<image>id`, `<image>_timestamp`, `<image>_url`) belongs to, or null. */
export function imageOfPart(name, definitionOf) {
  const [, image, part] = IMAGE_PART.exec(name) ?? [];
  return image && definitionOf(image)?.dataverseType === 'image' ? { image, part } : null;
}
/** The column a linked key stands for: beside the id of an image its parts are named after both (pictureid_picture_url). */
export function linkedColumnName(name) {
  for (let at = name.lastIndexOf('id_'); at > 0; at = name.lastIndexOf('id_', at - 1))
    if (name.startsWith(`${name.slice(0, at)}_`, at + 3)) return linkedNameColumn(name.slice(at + 3));
  return linkedNameColumn(name);
}
// The name column of a linked column is named after it twice (x_code_x_code_name).
function linkedNameColumn(name) {
  const column = name.slice(0, (name.length - '__name'.length) / 2);
  return column.slice(1, -1).includes('_') && name === `${column}_${column}_name`
    ? name.slice(column.length + 1)
    : name;
}
