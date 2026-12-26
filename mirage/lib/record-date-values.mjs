// The stored date values that a move of record dates reads and writes (record-dates.mjs). A value keeps the form it was
// written in: date only, seconds, fraction digits and offset. What moves is its time.
import { DataError } from './data-error.mjs';
import { parseDateValue } from './dataverse-values.mjs';
import { addDuration } from './time-calendar.mjs';

const DAY = 86_400_000;
const MINUTE = 60_000;
const FIRST = Date.UTC(1753, 0, 1);
const LAST = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

/**
 * How the time of a column moves: `day` by whole days, `wall` by the wall clock, and `local` as an instant, where days,
 * months and years follow the wall clock of the calendar's zone.
 */
export const DAY_KIND = 'day';
export const WALL_KIND = 'wall';
export const LOCAL_KIND = 'local';
/** A date without a time in a `local` column: midnight UTC, so that calendar days keep it a date. */
const BARE_KIND = 'bare';

/** The kind of one value of a column. */
export const kindOf = (text, kind) => (kind === LOCAL_KIND && text.trim().length === 10 ? BARE_KIND : kind);

/** The epoch milliseconds of a stored date text, or null for a value that is none. A text without an offset is UTC. */
export function dateMs(value) {
  if (typeof value !== 'string' || value.length < 10) return null;
  return parseDateValue(value)?.ms ?? null;
}

const offsetOf = (zone) => {
  if (!zone || zone.toUpperCase() === 'Z') return 0;
  const digits = zone.slice(1).replace(':', '');
  return (zone.startsWith('-') ? -1 : 1) * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2)));
};

/** `ms` written in the form of `text`. A time that the form cannot hold (a time of day, milliseconds) is added to it. */
export function writeLike(text, ms) {
  const separator = text.trim()[10];
  // What follows the minutes: seconds, fraction, offset.
  const rest = text.trim().slice(16);
  const seconds = rest.startsWith(':') ? 3 : 0;
  const fraction = /^\.(\d+)/.exec(rest.slice(seconds))?.[1] ?? '';
  const zone = rest.slice(seconds + (fraction ? fraction.length + 1 : 0));
  if (!separator && ms % DAY === 0) return new Date(ms).toISOString().slice(0, 10);
  const iso = new Date(ms + offsetOf(zone) * MINUTE).toISOString();
  const milliseconds = iso.slice(20, 23);
  // Digits after the milliseconds are no part of a time here: they stay as they were.
  const digits = milliseconds + fraction.slice(3);
  const kept = Number(milliseconds.slice(fraction.length)) > 0 ? Math.max(3, fraction.length) : fraction.length;
  const time =
    iso.slice(11, 16) +
    (seconds || !separator || kept || iso.slice(17, 19) !== '00' ? iso.slice(16, 19) : '') +
    (kept ? '.' + digits.slice(0, kept) : '');
  return iso.slice(0, 10) + (separator ?? 'T') + time + (separator ? zone : 'Z');
}

/** The text a column of `kind` stores for the instant `ms`; `like` is a value whose form it takes. */
export function writeInstant(ms, kind, calendar, like) {
  const at = kind === LOCAL_KIND || kind === BARE_KIND ? ms : calendar.toWall(ms);
  if (kind === DAY_KIND) {
    const day = Math.floor(at / DAY) * DAY;
    return like ? writeLike(like, day) : new Date(day).toISOString().slice(0, 10);
  }
  return like?.trim()[10] ? writeLike(like, at) : new Date(at).toISOString().replace('.000Z', 'Z');
}

const LAST_DAY = Date.UTC(9999, 11, 31);
/**
 * Whether a value of a date column stands for "never": the last day that the platform stores, 9999-12-31, with any time of
 * day, as written, in UTC or for a `local` column in the zone. `kind` is the one of the column, null without dates.
 */
export function isNever(value, kind, calendar) {
  const ms = kind ? dateMs(value) : null;
  if (ms === null) return false;
  if (ms >= LAST_DAY || value.trim().startsWith('9999-12-31')) return true;
  return kind === LOCAL_KIND && ms >= LAST_DAY - DAY && calendar.toWall(ms) >= LAST_DAY;
}

export const inRange = (ms) => ms >= FIRST && ms <= LAST;

export function assertInRange(ms, { table, id, column, value }) {
  if (inRange(ms)) return;
  throw new DataError(
    `${table}(${id}).${column} is ${value} and would leave the dates the platform stores (1753-01-01 to 9999-12-31). Nothing was moved. Leave the column out with exclude, or the record with a filter.`,
    422,
    'DateOutOfRange',
    { table, id, column, value },
  );
}

// The wall clock read as UTC is a calendar of its own, without changes of the clock.
const wallCalendar = (calendar) => ({
  toWall: (ms) => ms,
  toUtc: (ms) => ms,
  isBusinessDay: calendar.isBusinessDay,
});

/** Moves by a duration of parseDuration(): one function for each kind, epoch milliseconds to epoch milliseconds. */
export function durationShift(duration, calendar) {
  const wall = wallCalendar(calendar);
  const days = duration.sign * Math.trunc(duration.ms / DAY) * DAY;
  const whole = { ...duration, ms: 0 };
  return {
    [LOCAL_KIND]: (ms) => addDuration(ms, duration, calendar),
    [BARE_KIND]: (ms) => addDuration(ms, duration, wall),
    [WALL_KIND]: (ms) => addDuration(ms, duration, wall),
    [DAY_KIND]: (ms) => addDuration(ms, whole, wall) + days,
  };
}

/** Moves by a number of calendar days; the time of day stays. */
export function daysShift(days, calendar) {
  const wall = (ms) => ms + days * DAY;
  return {
    [LOCAL_KIND]: days ? (ms) => calendar.toUtc(calendar.toWall(ms) + days * DAY) : (ms) => ms,
    [BARE_KIND]: wall,
    [WALL_KIND]: wall,
    [DAY_KIND]: wall,
  };
}

/** Moves everything by the distance that takes the value `from` of a column of `kind` to the instant `to`. */
export function distanceShift(from, to, kind, calendar) {
  const isInstant = kind === LOCAL_KIND || kind === BARE_KIND;
  const instant = isInstant ? from : calendar.toUtc(from);
  const wall = isInstant ? calendar.toWall(from) : from;
  const target = calendar.toWall(to);
  const days = Math.floor(target / DAY) - Math.floor(wall / DAY);
  // A date without a time only says how many days lie between.
  const distance =
    kind === DAY_KIND ? { local: days * DAY, wall: days * DAY } : { local: to - instant, wall: target - wall };
  return {
    [LOCAL_KIND]: (ms) => ms + distance.local,
    [BARE_KIND]: (ms) => ms + distance.local,
    [WALL_KIND]: (ms) => ms + distance.wall,
    [DAY_KIND]: (ms) => ms + days * DAY,
  };
}

/**
 * The moved times of one row. `cells` is `[{ kind, ms }]`. Dates of one kind keep their order: a month end or a change of
 * the clock can put a start behind its end, and the later one then keeps its distance.
 */
export function shiftRow(cells, shift) {
  const moved = cells.map(({ kind, ms }) => shift[kind](ms));
  if (cells.length < 2) return moved;
  const order = cells.map((_, index) => index).sort((a, b) => cells[a].ms - cells[b].ms);
  const last = {};
  for (const index of order) {
    const { kind, ms } = cells[index],
      family = kind === BARE_KIND ? LOCAL_KIND : kind,
      previous = last[family];
    if (previous !== undefined && moved[index] < moved[previous])
      moved[index] = moved[previous] + (ms - cells[previous].ms);
    last[family] = index;
  }
  return moved;
}

/** The number of the calendar day of an instant. */
export const dayNumber = (ms, calendar) => Math.floor(calendar.toWall(ms) / DAY);
