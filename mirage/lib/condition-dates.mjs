// A query condition's date value as the platform reads it: .NET's lenient DateTime parse of the invariant culture
// (live cov7-fetchxml date-value-forms.*). The value check and the evaluator share it, so an accepted form also matches
// the rows the platform matches.
import { dateTimeBehavior, isDateOnlyField, parseDateValue } from './dataverse-values.mjs';

const MONTHS = [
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
];
// The date, an optional time after T or a space (with AM/PM) and an optional zone.
const SHAPE =
  /^(.+?)(?:(?:T|\s+)(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,7}))?)?(?:\s*([AP]M))?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i; // NOSONAR: anchored and applied to one condition value whose spaces readConditionDate collapsed, so it backtracks over no run of them; the lazy date part is what the date readers below take apart, so a split would change which values read
// Year first (2026-01-05, 2026-1-5, 2026.01.05), month first with and without a year (12/17/2026, 05.01.2026, 1/5,
// 1-5, 1.5) and a month name (Jan 5 2026, 5 January 2026). Day-first (17/12/2026) and digits alone (20260105) are none.
const YEAR_FIRST = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})$/;
const MONTH_FIRST = /^(\d{1,2})([-/.])(\d{1,2})(?:\2(\d{4}))?$/;
const NAME_FIRST = /^([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/i;
const DAY_FIRST_NAME = /^(\d{1,2})\s+([a-z]+)\.?,?\s+(\d{4})$/i;

const monthOfName = (name) => {
  const text = name.toLowerCase();
  const index = MONTHS.findIndex((month) => month === text || (text.length === 3 && month.startsWith(text)));
  return index < 0 ? null : index + 1;
};

function readDate(text, year) {
  let match = YEAR_FIRST.exec(text);
  if (match) return [+match[1], +match[3], +match[4]];
  match = MONTH_FIRST.exec(text);
  if (match) return [match[4] ? +match[4] : year, +match[1], +match[3]];
  match = NAME_FIRST.exec(text);
  if (match) return [+match[3], monthOfName(match[1]), +match[2]];
  match = DAY_FIRST_NAME.exec(text);
  if (match) return [+match[3], monthOfName(match[2]), +match[1]];
  return null;
}

function readHour(hour, meridiem) {
  if (!meridiem) return hour < 24 ? hour : null;
  if (hour < 1 || hour > 12) return null;
  return (hour % 12) + (meridiem.toUpperCase() === 'PM' ? 12 : 0);
}

function readZone(zone) {
  if (!zone) return null;
  if (zone.toUpperCase() === 'Z') return 0;
  const digits = zone.slice(1).replace(':', '');
  const hours = +digits.slice(0, 2),
    minutes = +digits.slice(2);
  if (hours > 14 || minutes > 59) return Number.NaN;
  return (zone.startsWith('-') ? -1 : 1) * (hours * 60 + minutes);
}

/**
 * The parts of a condition's date value, or null when the platform cannot read it. A value without a year is in `year`.
 * `wall` is the written date and time as a UTC instant; `offset` the written zone in minutes, null without one.
 */
export function readConditionDate(value, { year = new Date().getUTCFullYear() } = {}) {
  // Any run of spaces reads as one space, and SHAPE costs the square of a run's length.
  const text = String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  const shape = SHAPE.exec(text);
  if (!shape) return null;
  const date = readDate(shape[1].trim(), year);
  if (date?.[1] == null) return null;
  const [y, month, day] = date;
  const hour = readHour(+(shape[2] ?? 0), shape[6]);
  const minute = +(shape[3] ?? 0),
    second = +(shape[4] ?? 0);
  const offset = readZone(shape[7]);
  if (hour == null || minute > 59 || second > 59 || Number.isNaN(offset)) return null;
  if (y < 1 || y > 9999 || month < 1 || month > 12 || day < 1) return null;
  const wall = new Date(0);
  wall.setUTCFullYear(y, month - 1, day);
  wall.setUTCHours(hour, minute, second, shape[5] ? Math.trunc(Number(`0.${shape[5]}`) * 1000) : 0);
  if (wall.getUTCDate() !== day) return null;
  return { year: y, wall: wall.getTime(), offset, midnight: !shape[2] };
}

const pad = (number, size = 2) => String(number).padStart(size, '0');
const dayText = (ms) => {
  const date = new Date(ms);
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
};
const wallText = (ms) => new Date(ms).toISOString().slice(0, 23);

/**
 * A condition's date value written as Mirage compares it on the column. A date-only column takes the written date and a
 * time-zone-independent one the written date and time, whatever the zone (live cov7-fetchxml date-value-forms
 * dateonly.eq.iso-z, independent.eq.iso-offset); a user-local column reads a zone as an instant and a value without one
 * in the caller's zone. A value the platform cannot read is kept, for the check that refuses it.
 */
export function conditionDateLiteral(value, definition, now = Date.now()) {
  if (typeof value !== 'string' || value.trim() === '') return value;
  const parsed = readConditionDate(value, { year: new Date(now).getUTCFullYear() });
  if (!parsed) return value;
  if (isDateOnlyField(definition)) return dayText(parsed.wall);
  if (dateTimeBehavior(definition) === 'timezoneindependent')
    return parsed.midnight ? dayText(parsed.wall) : wallText(parsed.wall);
  if (parseDateValue(value)) return value;
  if (parsed.offset != null) return new Date(parsed.wall - parsed.offset * 60000).toISOString();
  return parsed.midnight ? dayText(parsed.wall) : wallText(parsed.wall);
}
