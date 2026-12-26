// The time zone of a portal visitor, for the dates a form posts to a user-local column. Recorded live 2026-12-23, two
// equal runs: the page's script writes timezoneoffset, isDSTSupport and isDSTObserved; the server answers them once with
// timeZoneCode, a Dataverse time zone code, and reads a posted time without a Z as local time of that zone. The zone
// settings of the site, the organization and the user play no part.
import { parseCookies } from './auth-session.mjs';
import { TIME_ZONE_IDS } from './platform-time-zones.mjs';
import { offsetAt, wallToUtc, zoneOffsetFunction } from './portal-query-time-zone.mjs';

// getTimezoneOffset() of the browser -> the code the server chose with summer time supported but not in effect, supported
// and in effect, and not supported (also when a flag is missing). Recorded live 2026-12-24 for every quarter hour from -840
// to 720, two equal runs: these offsets get a cookie, null where the server set none, and every other quarter hour gets
// none at all. A value that is no such offset gets none too; what the server does with it is not recorded.
const RECORDED_CODES = new Map([
  ['720', [null, null, 0]],
  ['660', [null, null, 6]],
  ['600', [7, null, 2]],
  ['570', [null, null, 8]],
  ['540', [3, 7, 9]],
  ['480', [4, 3, 11]],
  ['420', [10, 307, 15]],
  ['360', [20, 306, 33]],
  ['300', [35, 308, 45]],
  ['240', [50, 35, 55]],
  ['210', [60, null, null]],
  ['180', [72, 50, 70]],
  ['150', [null, 60, null]],
  ['120', [73, 72, 76]],
  ['60', [80, 73, 83]],
  ['0', [84, 80, 92]],
  ['-60', [110, 84, 113]],
  ['-120', [130, 110, 140]],
  ['-180', [129, 130, 150]],
  ['-210', [160, null, null]],
  ['-240', [176, 129, 165]],
  ['-270', [null, 160, 175]],
  ['-300', [null, 176, 185]],
  ['-330', [null, null, 190]],
  ['-345', [null, null, 193]],
  ['-360', [196, null, 195]],
  ['-390', [null, null, 203]],
  ['-420', [208, 196, 205]],
  ['-480', [227, 208, 210]],
  ['-525', [null, null, 231]],
  ['-540', [241, 227, 235]],
  ['-570', [250, null, 245]],
  ['-600', [255, 241, 260]],
  ['-630', [274, 250, null]],
  ['-660', [277, 255, 280]],
  ['-690', [null, 274, null]],
  ['-720', [290, 277, 284]],
  ['-765', [299, null, null]],
  ['-780', [300, 290, null]],
  ['-825', [null, 299, null]],
  ['-840', [null, 300, null]],
]);
const codeOf = ({ timezoneoffset, isDSTSupport, isDSTObserved }) => {
  const codes = RECORDED_CODES.get(timezoneoffset);
  if (!codes) return null;
  if (isDSTSupport !== 'true' || !isDSTObserved) return codes[2];
  return codes[isDSTObserved === 'true' ? 1 : 0];
};

/** The Set-Cookie the server answers a request with, or null: a code the browser has, whatever its text, stays. */
export function visitorZoneCookie(header) {
  const cookies = parseCookies(header);
  const code = cookies.timeZoneCode ? null : codeOf(cookies);
  return code == null ? null : `timeZoneCode=${code}; path=/; secure; HttpOnly; SameSite=Lax`;
}

// Codes of the recorded choices that the zone list does not hold: Alberta, British Columbia and Manitoba Standard Time,
// with their IANA zones of Unicode CLDR (common/supplemental/windowsZones.xml).
const MORE_ZONES = [
  [306, 'Alberta Standard Time', 'America/Edmonton'],
  [307, 'British Columbia Standard Time', 'America/Vancouver'],
  [308, 'Manitoba Standard Time', 'America/Winnipeg'],
];
const zones = new Map([...TIME_ZONE_IDS, ...MORE_ZONES].map(([code, , iana]) => [String(code), { iana }]));
/**
 * The zone of a request's Cookie header, as minutes east of UTC or a function of the instant: UTC without zone cookies, with
 * cookies that give no code and for a code that is no number. A request without a code yet reads its dates in the zone of the
 * code it is about to get. A number that names no zone answers { unknownCode }: the site stores no date then (all recorded).
 */
export function visitorZone(header) {
  const cookies = parseCookies(header);
  const code = cookies.timeZoneCode || String(codeOf(cookies));
  const zone = zones.get(code);
  if (!zone) return /^\d+$/.test(code) ? { unknownCode: code } : 0;
  zone.offset ??= zoneOffsetFunction(zone.iana);
  return zone.offset;
}

/**
 * The instant of a local time (ms of the wall clock read as UTC). A time the clock shows twice is the first one, and one it
 * skips is read with the offset before the change (recorded live 2026-12-23, two equal runs, in code 130).
 */
export function visitorTimeToUtc(wall, zone) {
  const ms = wallToUtc(wall, zone);
  const before = offsetAt(zone, ms - 2 * 3600000);
  const first = wall - before * 60000;
  const skipped = wall - offsetAt(zone, ms) * 60000 !== ms;
  return skipped || (first < ms && offsetAt(zone, first) === before) ? first : ms;
}
