// Works out the times and durations of the `time` setting (simulation-settings.mjs holds their grammar) in the calendar of
// the organization: years, months, days and business days move the wall time of its zone, smaller units are exact.
import { WINDOWS_TIME_ZONES } from './windows-time-zones.mjs';
import { isTimeZoneName, zoneOffsetFunction } from './portal-query-time-zone.mjs';
import { parseDuration, parseWhenParts } from './simulation-settings.mjs';

export { parseDuration };

const DAY = 86_400_000;
const MINUTE = 60_000;
/** The dates the platform stores. */
export const FIRST_TIME = Date.UTC(1753, 0, 1);
export const LAST_TIME = Date.UTC(9999, 11, 31, 23, 59, 59);

const windowsZones = new Map(Object.entries(WINDOWS_TIME_ZONES).map(([name, iana]) => [name.toLowerCase(), iana]));

/**
 * The calendar of one organization. `zone`: an IANA or Windows name, a fixed offset in minutes east of UTC, or null (UTC).
 * Wall times are epoch milliseconds of the wall clock read as UTC.
 */
export function createTimeCalendar({ zone = null } = {}) {
  /** @type {(ms: number) => number} */
  let offsetAt = (_ms) => 0,
    name = 'UTC';
  if (typeof zone === 'number' && Number.isFinite(zone)) {
    offsetAt = (_ms) => zone;
    const minutes = Math.abs(zone);
    if (zone)
      name = `UTC${zone < 0 ? '-' : '+'}${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  } else if (zone) {
    name = windowsZones.get(String(zone).toLowerCase()) ?? zone;
    if (!isTimeZoneName(name)) throw new Error(`time.zone: ${JSON.stringify(zone)} is not a known time zone name.`);
    offsetAt = zoneOffsetFunction(name);
  }
  const toWall = (ms) => ms + offsetAt(ms) * MINUTE;
  // A wall time that occurs twice is the first instant. One that a change skips is the first instant after the gap.
  const toUtc = (wall) => {
    const offsets = [...new Set([offsetAt(wall - DAY), offsetAt(wall + DAY)])];
    const instants = offsets.map((offset) => wall - offset * MINUTE).filter((ms) => toWall(ms) === wall);
    if (instants.length) return Math.min(...instants);
    // The change lies between the two readings of the skipped time: find it to the minute.
    let [low, high] = offsets.map((offset) => wall - offset * MINUTE).sort((a, b) => a - b);
    const after = offsetAt(high);
    while (high - low > MINUTE) {
      const middle = low + Math.floor((high - low) / 2 / MINUTE) * MINUTE;
      if (offsetAt(middle) === after) high = middle;
      else low = middle;
    }
    return Math.ceil(high / MINUTE) * MINUTE;
  };
  const isBusinessDay = (wall) => ![0, 6].includes(new Date(wall).getUTCDay());
  return Object.freeze({ zone: name, offsetAt, toWall, toUtc, isBusinessDay });
}

function addMonths(wall, months) {
  if (!months) return wall;
  const date = new Date(wall),
    day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const last = new Date(date);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  return date.setUTCDate(Math.min(day, last.getUTCDate()));
}

function addBusinessDays(wall, count, step, calendar) {
  // Whole weeks first: a week has the same number of business days wherever it starts.
  let at = wall,
    left = count;
  const perWeek = [0, 1, 2, 3, 4, 5, 6].filter((day) => calendar.isBusinessDay(day * DAY)).length;
  const weeks = Math.max(0, Math.floor(left / perWeek) - 1);
  at += step * weeks * 7 * DAY;
  left -= weeks * perWeek;
  while (left > 0) {
    at += step * DAY;
    if (calendar.isBusinessDay(at)) left -= 1;
  }
  return at;
}

/** `ms` plus a duration (a text or the result of parseDuration), in the calendar's zone. */
export function addDuration(ms, duration, calendar) {
  const {
    sign,
    years,
    months,
    days,
    businessDays,
    ms: exact,
  } = typeof duration === 'string' ? parseDuration(duration) : duration;
  let at = ms;
  if (years || months || days || businessDays) {
    const wall = calendar.toWall(ms);
    let next = addMonths(wall, sign * (years * 12 + months)) + sign * days * DAY;
    if (Number.isFinite(next) && businessDays) next = addBusinessDays(next, businessDays, sign, calendar);
    if (next !== wall) at = calendar.toUtc(next);
  }
  return at + sign * exact;
}

const dayOf = (wall) => Math.floor(wall / DAY) * DAY;
const monthStart = (wall, every, add = 0) => {
  const date = new Date(wall);
  return Date.UTC(date.getUTCFullYear(), Math.floor(date.getUTCMonth() / every) * every + add * every, 1);
};
// A week starts on Monday; 1 January 1970 was a Thursday.
const weekStart = (wall) => dayOf(wall) - ((Math.floor(wall / DAY) + 3) % 7) * DAY;
const PERIODS = {
  Day: (wall, add) => dayOf(wall) + add * DAY,
  Week: (wall, add) => weekStart(wall) + add * 7 * DAY,
  Month: (wall, add) => monthStart(wall, 1, add),
  Quarter: (wall, add) => monthStart(wall, 3, add),
  Year: (wall, add) => monthStart(wall, 12, add),
};

function anchorWall({ anchor, weekDay }, wall) {
  if (anchor === 'today') return dayOf(wall);
  if (anchor === 'tomorrow') return dayOf(wall) + DAY;
  if (anchor === 'yesterday') return dayOf(wall) - DAY;
  if (anchor === 'nextWeekDay') return dayOf(wall) + ((weekDay - new Date(wall).getUTCDay() + 7) % 7 || 7) * DAY;
  const [, edge, period] = /^(start|end)Of(\w+)$/.exec(anchor);
  return edge === 'start' ? PERIODS[period](wall, 0) : PERIODS[period](wall, 1) - 1000;
}

/** The epoch milliseconds of a "when" text; relative ones count from `now`. */
export function parseWhen(text, { now, calendar }) {
  const parts = parseWhenParts(text);
  let at = now;
  if (parts.instant !== undefined) at = parts.instant;
  else if (parts.wall !== undefined) at = calendar.toUtc(parts.wall);
  else {
    if (parts.anchor !== 'now') {
      const wall = anchorWall(parts, calendar.toWall(now));
      at = calendar.toUtc(parts.time === null ? wall : dayOf(wall) + parts.time * MINUTE);
    }
    for (const duration of parts.durations) at = addDuration(at, duration, calendar);
  }
  if (!(at >= FIRST_TIME && at <= LAST_TIME))
    throw new Error(
      `${JSON.stringify(String(text))} lies outside the dates the platform stores (1753-01-01 to 9999-12-31).`,
    );
  return at;
}
