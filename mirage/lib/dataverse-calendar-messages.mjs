import { idOf, argsOf, rowOf } from './dataverse-message-context.mjs';
// Simulated Dataverse time zone and calendar messages: LocalTimeFromUtcTime, GetTimeZoneCodeByLocalizedName,
// GetAllTimeZonesWithDisplayName, ExpandCalendar, QuerySchedule, Search, RetrieveExchangeAppointments, Book, Reschedule,
// Validate, AddRecurrence, CreateInstance, CreateException, DeleteOpenInstances and ValidateRecurrenceRule.
//
// Time conversion: natively Windows converts and the timezonerule table is deprecated, so the simulator converts with IANA
// zones (Intl) for every platform time zone code (platform-time-zones.mjs TIME_ZONE_IDS).
// Recurrence expands on demand from the series rule. Materialised instance rows win over generated occurrences.
// ponytail: calendar rules repeat by RRULE FREQ=DAILY or WEEKLY only (other frequencies are refused), a lower rank trims a higher
// one on the same span, and Book on a series validates attendees against the first occurrence only.
import { randomUUID } from 'node:crypto';
import { DataError } from './data-error.mjs';
import { belongsToActivity } from './dataverse-activity-parties.mjs';
import { fixedScaleNumeric } from './exact-numeric.mjs';
import { metadataCacheMiss, unsupportedTable } from './dataverse-operation-signatures.mjs';
import { privilegeName, uuidV5 } from './dataverse-security.mjs';
import { organizationRecord } from './organization-context.mjs';
import { contextUrl } from './dataverse-odata.mjs';
import { TIME_ZONE_DEFINITIONS, TIME_ZONE_IDS } from './platform-time-zones.mjs';

const MIN = 60000;
const DAY = 86400000;
const UTC_CODE = 92;
const LOCALE_EN_US = 1033;
const ZERO_GUID = '00000000-0000-0000-0000-000000000000';
// Activity tables the scheduling messages process; another activity table has no Validate processor.
const SCHEDULED_TABLES = new Set(['appointment', 'recurringappointmentmaster', 'serviceappointment']);
const MAX_DAYS = 366 * 100;
// RecurrencePatternType 0 Daily, 1 Weekly, 2 Monthly, 3 Yearly. PatternEndType 1 No End Date, 2 Occurrences, 3 Pattern End Date.
const PATTERN = { daily: 0, weekly: 1, monthly: 2, yearly: 3 };
const END = { noEnd: 1, occurrences: 2, endDate: 3 };
// TimeCode enum 0 Available, 1 Busy, 2 Unavailable, 3 Filter.
const TIME_CODE = { Available: 0, Busy: 1, Unavailable: 2, Filter: 3 };
const BUSY = TIME_CODE.Busy;
// appointment InstanceTypeCode 2 is Recurring Instance (documented); 1 (series master) and 3 (exception) are a guess.
const INSTANCE = { master: 1, instance: 2, exception: 3 };
// SubCode 7 is Appointment.
const SUBCODE_APPOINTMENT = 7;
// The object type code of appointment in TimeInfo.SourceTypeCode is a guess.
const APPOINTMENT_OTC = 4201;

// ErrorInfo and ValidationResult carry no documented error-code strings; this name is a guess.
const ERROR_RESOURCE_BUSY = 'ResourceBusy';
// Book or Reschedule failed due to invalid data (0x80060914), the documented scheduling error.
const SCHEDULING_INVALID_DATA = {
  code: '0x80060914',
  message: 'Book or Reschedule operation failed due to invalid data.',
};

// Every platform code: Windows standard name and IANA zone (TIME_ZONE_IDS). Display names come from TIME_ZONE_DEFINITIONS.
const ZONES = TIME_ZONE_IDS.map(([code, standardName, iana]) => ({
  code,
  standardName,
  iana,
  userInterfaceName: TIME_ZONE_DEFINITIONS.find(([platform]) => platform === code)?.[1] ?? standardName,
}));
const ZONE_BY_CODE = new Map(ZONES.map((zone) => [zone.code, zone]));

const key = (value) => String(value ?? '').toLowerCase();
const sameId = (a, b) => key(a) === key(b);
/** Whether a value reads as a number above zero; an absent or non-numeric value does not. */
const isPositive = (value) => Number(value) > 0;
// A GUID from a string, an object's id or @odata.id, or the first GUID-valued property of a reference object.

const tableOf = (store, logical) => (store.state.tables[logical] ??= []);
// Function parameters arrive as c.params and action parameters as the body; a SOAP call carries both.
const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });
const notFound = (logical, id) =>
  new DataError(`${logical} With Id = ${id} Does Not Exist`, 404, 'NotFound', { id, innerCode: '0x80040217' });
const schedulingInvalid = () =>
  new DataError(SCHEDULING_INVALID_DATA.message, 400, 'InvalidRequest', { innerCode: SCHEDULING_INVALID_DATA.code });
const instantOf = (value, name) => {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw invalid(`${name} must be a date and time.`);
  return ms;
};
const optionalInstant = (value) =>
  value === undefined || value === null || value === '' ? null : instantOf(value, 'date');
const integerOf = (value, name) => {
  const number = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isInteger(number))
    throw invalid(`${name} must be an integer.`);
  return number;
};
const iso = (ms) => new Date(ms).toISOString();
const wholeSeconds = (ms) => iso(ms).replace(/\.000Z$/, 'Z');
// An Edm.Double member: a whole number keeps its decimal point (1.0).
const double = (value) => (Number.isInteger(value) ? fixedScaleNumeric(value, 1, 'Decimal') : value);
const CALENDAR_RULE_OTC = 4004;
const TIME_CODE_NAMES = ['Available', 'Busy', 'Unavailable', 'Filter'];
// Microsoft.Crm.Sdk.SubCode, by value.
const SUBCODE_NAMES = [
  'Unspecified',
  'Schedulable',
  'Committed',
  'Uncommitted',
  'Break',
  'Holiday',
  'Vacation',
  'Appointment',
  'ResourceStartTime',
  'ResourceServiceRestriction',
  'ResourceCapacity',
  'ServiceRestriction',
  'ServiceCost',
];

// ---- time zones ----

const formatters = new Map();
function zoneFormat(iana) {
  let format = formatters.get(iana);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: iana,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(iana, format);
  }
  return format;
}

// The zone's offset from UTC at an instant, in minutes (positive east of Greenwich).
export function offsetMinutes(iana, utcMs) {
  const parts = Object.fromEntries(
    zoneFormat(iana)
      .formatToParts(new Date(utcMs))
      .map((part) => [part.type, Number(part.value)]),
  );
  const wallAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return Math.round((wallAsUtc - Math.floor(utcMs / 1000) * 1000) / MIN);
}

// The wall-clock fields of an instant in a zone.
function wallOf(iana, utcMs) {
  const offset = offsetMinutes(iana, utcMs);
  const wall = new Date(utcMs + offset * MIN);
  return {
    y: wall.getUTCFullYear(),
    m: wall.getUTCMonth() + 1,
    d: wall.getUTCDate(),
    hh: wall.getUTCHours(),
    mm: wall.getUTCMinutes(),
    offset,
  };
}

// The instant of a wall-clock time (given as if it were UTC) in a zone. A time inside a spring-forward gap resolves with the
// offset in force after the gap. ponytail: ambiguous fall-back times take the later offset, not the first occurrence.
function utcFromWall(iana, wallMs) {
  const first = offsetMinutes(iana, wallMs);
  return wallMs - offsetMinutes(iana, wallMs - first * MIN) * MIN;
}

function zoneOf(code) {
  const zone = ZONE_BY_CODE.get(Number(code));
  // Live cov-operations local-time-unknown-zone.
  if (!zone) throw invalid(`Unable to find TimeZoneDefinition with time zone code ${code}`);
  return zone;
}

// Bias is minutes west of UTC: the smallest offset of 2026 (sampled on the 15th of each month), negated. The organization's
// rows may hold an older bias; GetAllTimeZonesWithDisplayName answers this one (live operations-functions: Asuncion 180,
// Casablanca 0 against the rows' 240 and 0).
function currentBias(zone) {
  if (!zone?.iana) return null;
  const offsets = Array.from({ length: 12 }, (_, month) => offsetMinutes(zone.iana, Date.UTC(2026, month, 15)));
  return -Math.min(...offsets) || 0;
}

// Seeds the timezonedefinition and timezonelocalizedname rows for the seeded subset. The rule table is deprecated, so
// timezonerule has no rows.
function seedTimeZones(store) {
  const organizationId = organizationRecord(store)?.organizationid ?? ZERO_GUID;
  const definitions = tableOf(store, 'timezonedefinition');
  const localized = tableOf(store, 'timezonelocalizedname');
  // A supplied definition keeps its id, row version, names, bias and retired order, and a supplied code the platform list
  // lacks is kept (live operations-functions GetAllTimeZonesWithDisplayName.timezonedefinition.success answers the
  // organization's rows).
  const supplied = new Map(definitions.map((row) => [Number(row.timezonecode), row]));
  definitions.length = 0;
  localized.length = 0;
  const known = new Set(ZONES.map((zone) => zone.code));
  const extra = [...supplied.values()]
    .filter((row) => !known.has(Number(row.timezonecode)) && row.standardname)
    .map((row) => ({ code: Number(row.timezonecode), standardName: row.standardname, iana: null }));
  for (const zone of [...ZONES, ...extra].sort((a, b) => a.code - b.code)) {
    const own = supplied.get(zone.code);
    const timezonedefinitionid = own?.timezonedefinitionid ?? uuidV5(organizationId, `timezonedefinition:${zone.code}`);
    const standardname = own?.standardname ?? zone.standardName;
    // The row keeps the organization's name; the function answers the localized display name.
    const userinterfacename = own?.userinterfacename ?? zone.userInterfaceName ?? standardname;
    const displayName = zone.userInterfaceName ?? userinterfacename;
    // The row keeps the organization's bias; the function answers the zone's current one (currentBias).
    const bias = Number.isInteger(own?.bias) ? own.bias : (currentBias(zone) ?? 0);
    definitions.push({
      timezonedefinitionid,
      timezonecode: zone.code,
      standardname,
      userinterfacename,
      bias,
      retiredorder: Number(own?.retiredorder) || 0,
      ...(own?.versionnumber == null ? {} : { versionnumber: Number(own.versionnumber) }),
    });
    localized.push({
      timezonelocalizednameid: uuidV5(organizationId, `timezonelocalizedname:${zone.code}:${LOCALE_EN_US}`),
      timezonedefinitionid,
      cultureid: LOCALE_EN_US,
      standardname,
      userinterfacename: displayName,
    });
  }
}

// ---- recurrence ----

const dayNumber = (y, m, d) => Math.floor(Date.UTC(y, m - 1, d) / DAY);
const weekdayOf = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
// The nth weekday of a month: 1..4, with 5 meaning the last. The instance picklist values are a guess.
const nthMatches = (instance, d, y, m) =>
  instance === 5 ? d + 7 > daysInMonth(y, m) : Math.floor((d - 1) / 7) + 1 === instance;

// The rule fields a series needs, checked the way the service checks a recurrence rule before it stores one.
function checkRule(rule) {
  const type = integerOf(rule.recurrencepatterntype, 'RecurrencePatternType');
  if (!Object.values(PATTERN).includes(type)) throw invalid('RecurrencePatternType must be 0, 1, 2 or 3.');
  if (rule.interval !== undefined && integerOf(rule.interval, 'Interval') < 1)
    throw invalid('Interval must be at least 1.');
  const endType = rule.patternendtype === undefined ? END.noEnd : integerOf(rule.patternendtype, 'PatternEndType');
  if (![END.noEnd, END.occurrences, END.endDate].includes(endType)) throw invalid('PatternEndType must be 1, 2 or 3.');
  checkPatternEnd(rule, endType);
  checkPatternFields(rule, type);
  return type;
}

function checkPatternEnd(rule, endType) {
  if (endType === END.occurrences && integerOf(rule.occurrences, 'Occurrences') < 1)
    throw invalid('Occurrences must be at least 1.');
  if (endType !== END.endDate) return;
  if (rule.patternenddate == null) throw invalid('PatternEndDate is required for an end date.');
  if (instantOf(rule.patternenddate, 'PatternEndDate') < instantOf(rule.patternstartdate, 'PatternStartDate'))
    throw invalid('PatternEndDate must be on or after PatternStartDate.');
}

function checkPatternFields(rule, type) {
  if (type === PATTERN.weekly) checkWeeklyPattern(rule);
  if (type === PATTERN.monthly || type === PATTERN.yearly) checkMonthlyPattern(rule);
  if (type === PATTERN.yearly) checkYearlyPattern(rule);
}

function checkWeeklyPattern(rule) {
  const mask = integerOf(rule.daysofweekmask, 'DaysOfWeekMask');
  if (mask < 1 || mask > 127) throw invalid('DaysOfWeekMask must be between 1 and 127.');
}

function checkMonthlyPattern(rule) {
  const day = integerOf(rule.dayofmonth, 'DayOfMonth');
  if (!rule.isnthmonthly && !rule.isnthyearly && (day < 1 || day > 31))
    throw invalid('DayOfMonth must be between 1 and 31.');
}

function checkYearlyPattern(rule) {
  const month = integerOf(rule.monthofyear, 'MonthOfYear');
  if (month < 1 || month > 12) throw invalid('MonthOfYear must be between 1 and 12.');
}

// Whether a local date (day number) is an occurrence of the rule. n0 is the day number of the pattern start.
function dayMatches(rule, n0, dayN, wall) {
  const { y, m, d } = wall;
  const type = Number(rule.recurrencepatterntype);
  const interval = Math.max(1, Number(rule.interval ?? 1));
  const start = fromDayNumber(n0);
  if (type === PATTERN.daily) return (dayN - n0) % interval === 0;
  if (type === PATTERN.weekly) {
    const first = Number(rule.firstdayofweek ?? 0);
    const offset = (weekdayOf(start.y, start.m, start.d) - first + 7) % 7;
    const week = Math.floor((dayN - n0 + offset) / 7);
    return week % interval === 0 && (Number(rule.daysofweekmask) & (1 << weekdayOf(y, m, d))) !== 0;
  }
  if (type === PATTERN.monthly) {
    if (((y - start.y) * 12 + (m - start.m)) % interval !== 0) return false;
    if (rule.isnthmonthly)
      return (
        (Number(rule.daysofweekmask) & (1 << weekdayOf(y, m, d))) !== 0 && nthMatches(Number(rule.instance), d, y, m)
      );
    return d === Number(rule.dayofmonth);
  }
  if (type === PATTERN.yearly) {
    if ((y - start.y) % interval !== 0 || m !== Number(rule.monthofyear)) return false;
    if (rule.isnthyearly)
      return (
        (Number(rule.daysofweekmask) & (1 << weekdayOf(y, m, d))) !== 0 && nthMatches(Number(rule.instance), d, y, m)
      );
    return d === Number(rule.dayofmonth);
  }
  return false;
}

function fromDayNumber(n) {
  const date = new Date(n * DAY);
  return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
}

function deletedOccurrences(master) {
  try {
    return new Set(JSON.parse(master.deletedexceptionslist || '[]').map((value) => Date.parse(value)));
  } catch {
    return new Set();
  }
}

// Occurrences of a series that overlap [fromMs, toMs), in start order. Each is { startMs, endMs, materialized }: materialized
// marks an occurrence that already has an instance or exception row, so callers read that row instead.
function seriesOccurrences(store, master, fromMs, toMs) {
  const rule = rowOf(store, 'recurrencerule', 'ruleid', idOf(master.ruleid));
  if (!rule) return [];
  const zone = zoneOf(master.utcconversiontimezonecode ?? UTC_CODE);
  const first = wallOf(zone.iana, instantOf(rule.patternstartdate, 'PatternStartDate'));
  const n0 = dayNumber(first.y, first.m, first.d);
  const time = wallOf(zone.iana, instantOf(rule.starttime ?? rule.patternstartdate, 'StartTime'));
  const durationMs = Number(rule.duration ?? master.duration ?? 0) * MIN;
  const lastWindow = wallOf(zone.iana, toMs);
  let lastDay = dayNumber(lastWindow.y, lastWindow.m, lastWindow.d);
  const endType = Number(rule.patternendtype ?? END.noEnd);
  if (endType === END.endDate) lastDay = Math.min(lastDay, dayNumber(...dateParts(zone.iana, rule.patternenddate)));
  const deleted = deletedOccurrences(master);
  const rows = tableOf(store, 'appointment').filter((row) => sameId(row.seriesid, master.activityid));
  const materialized = new Set(
    rows.flatMap((row) => [Date.parse(row.originalstartdate), Date.parse(row.scheduledstart)]).filter(Number.isFinite),
  );
  const limit = endType === END.occurrences ? Number(rule.occurrences) : Infinity;
  const out = [];
  let index = 0;
  for (let n = 0; n < MAX_DAYS && n0 + n <= lastDay; n += 1) {
    const dayN = n0 + n;
    const wall = fromDayNumber(dayN);
    if (!dayMatches(rule, n0, dayN, wall)) continue;
    index += 1;
    if (index > limit) break;
    const startMs = utcFromWall(zone.iana, Date.UTC(wall.y, wall.m - 1, wall.d, time.hh, time.mm));
    if (deleted.has(startMs)) continue;
    const endMs = startMs + durationMs;
    if (startMs >= toMs) break;
    if (endMs <= fromMs) continue;
    out.push({ startMs, endMs, materialized: materialized.has(startMs) });
  }
  return out;
}

function dateParts(iana, value) {
  const w = wallOf(iana, instantOf(value, 'PatternEndDate'));
  return [w.y, w.m, w.d];
}

// Busy blocks of a resource (an activityparty partyid) in [fromMs, toMs): its appointments, and the unmaterialised occurrences
// of its series. Each block is { activityId, startMs, endMs }.
function busyBlocks(store, resourceId, fromMs, toMs, exceptActivity = null) {
  const blocks = [];
  for (const party of tableOf(store, 'activityparty').filter((row) => sameId(row.partyid, resourceId))) {
    appendBusyParty(store, party, fromMs, toMs, exceptActivity, blocks);
  }
  return blocks.sort((left, right) => left.startMs - right.startMs);
}

function appendBusyParty(store, party, fromMs, toMs, exceptActivity, blocks) {
  const activityId = idOf(party.activityid);
  if (!activityId) return;
  const row =
    belongsToActivity(party, activityId, 'appointment') && rowOf(store, 'appointment', 'activityid', activityId);
  if (row) {
    if (exceptActivity?.logical === 'appointment' && sameId(activityId, exceptActivity.id)) return;
    const startMs = Date.parse(row.scheduledstart);
    const endMs = Date.parse(row.scheduledend);
    if (row.statecode === 0 && startMs < toMs && fromMs < endMs) blocks.push({ activityId, startMs, endMs });
    return;
  }
  appendBusySeries(store, party, activityId, fromMs, toMs, exceptActivity, blocks);
}

function appendBusySeries(store, party, activityId, fromMs, toMs, exceptActivity, blocks) {
  if (!belongsToActivity(party, activityId, 'recurringappointmentmaster')) return;
  if (exceptActivity?.logical === 'recurringappointmentmaster' && sameId(activityId, exceptActivity.id)) return;
  const master = rowOf(store, 'recurringappointmentmaster', 'activityid', activityId);
  if (!master) return;
  for (const occurrence of seriesOccurrences(store, master, fromMs, toMs))
    if (!occurrence.materialized) blocks.push({ activityId, startMs: occurrence.startMs, endMs: occurrence.endMs });
}

// ---- availability and calendar rules ----

function intersect(left, right) {
  return left.flatMap(([s1, e1]) =>
    right.map(([s2, e2]) => [Math.max(s1, s2), Math.min(e1, e2)]).filter(([s, e]) => e > s),
  );
}

// The overlaps of two span lists, in the order of the left spans, as one sweep: both lists sorted by start and
// disjoint (see disjointSpans), so a pointer into the right spans only moves forward and each span is met by a few
// others. An optional work object counts the comparisons made.
export function intersectSpans(left, right, work = null) {
  const out = [];
  let first = 0;
  for (const [s1, e1] of left) {
    const start = first;
    while (first < right.length && right[first][1] <= s1) first += 1;
    let last = first;
    while (last < right.length && right[last][0] < e1) {
      const s = Math.max(s1, right[last][0]);
      const e = Math.min(e1, right[last][1]);
      if (e > s) out.push([s, e]);
      last += 1;
    }
    if (work) work.comparisons += 1 + (first - start) + (last - first);
  }
  return out;
}

// The positive spans sorted by start, with those that strictly overlap merged: disjoint and ascending, as
// intersectSpans needs. Touching spans stay apart, so each keeps the split it has.
export function disjointSpans(spans) {
  const merged = [];
  for (const [startMs, endMs] of spans.filter(([s, e]) => e > s).toSorted((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = merged.at(-1);
    if (last && startMs < last[1]) last[1] = Math.max(last[1], endMs);
    else merged.push([startMs, endMs]);
  }
  return merged;
}

const RRULE_DAY = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const STEP = 15 * MIN;
// Inner calendars nest up to this depth.
const MAX_NEST = 5;

// A calendar rule's RRULE pattern as a recurrence rule. ponytail: FREQ DAILY or WEEKLY only; a weekly rule without BYDAY repeats
// on every day.
function patternOf(text) {
  /** @type {Partial<Record<string, string>>} */
  const parts = Object.fromEntries(
    String(text)
      .split(';')
      .map((part) => {
        const [name, value = ''] = part.split('=');
        return [name.trim().toUpperCase(), value.trim().toUpperCase()];
      }),
  );
  if (parts.FREQ !== 'DAILY' && parts.FREQ !== 'WEEKLY')
    throw invalid('Calendar rule pattern must use FREQ=DAILY or FREQ=WEEKLY.');
  const interval = parts.INTERVAL === undefined ? 1 : integerOf(parts.INTERVAL, 'INTERVAL');
  if (interval < 1) throw invalid('INTERVAL must be at least 1.');
  let mask = 0;
  for (const day of (parts.BYDAY ?? '').split(',').filter(Boolean)) {
    if (!(day in RRULE_DAY)) throw invalid('BYDAY must name MO, TU, WE, TH, FR, SA or SU.');
    mask |= 1 << RRULE_DAY[day];
  }
  return {
    recurrencepatterntype: parts.FREQ === 'DAILY' ? PATTERN.daily : PATTERN.weekly,
    interval,
    daysofweekmask: mask || 127,
    firstdayofweek: 0,
  };
}

// Blocks of a calendar's rules overlapping [fromMs, toMs): { startMs, endMs, rule, calendarId }. A leaf rule is a block at its
// starttime, or inside an inner calendar at its offset from base (the day's local midnight). A pattern rule places a block, or
// its inner calendar's rules, on each matching day of its effective interval, in its zone or the calendar's zone (default UTC).
function expandRules(store, calendarId, fromMs, toMs, base = null, depth = 0) {
  if (depth > MAX_NEST) return [];
  const calendar = rowOf(store, 'calendar', 'calendarid', calendarId);
  const blocks = [];
  for (const rule of tableOf(store, 'calendarrule').filter((row) => sameId(idOf(row.calendarid), calendarId))) {
    if (!rule.pattern) {
      appendLeafRule(rule, calendarId, fromMs, toMs, base, blocks);
      continue;
    }
    appendPatternRules(store, rule, { calendarZone: calendar?.timezonecode, calendarId, fromMs, toMs, depth, blocks });
  }
  return blocks;
}

function appendLeafRule(rule, calendarId, fromMs, toMs, base, blocks) {
  let startMs;
  if (base !== null) startMs = base + Number(rule.offset ?? 0) * MIN;
  else startMs = rule.starttime ? Date.parse(rule.starttime) : Number.NaN;
  const endMs = rule.duration != null ? startMs + Number(rule.duration) * MIN : Date.parse(rule.endtime);
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && startMs < toMs && fromMs < endMs)
    blocks.push({ startMs, endMs, rule, calendarId });
}

function appendPatternRules(store, rule, { calendarZone, calendarId, fromMs, toMs, depth, blocks }) {
  const zone = zoneOf(rule.timezonecode ?? calendarZone ?? UTC_CODE);
  const recurrence = patternOf(rule.pattern);
  const first = wallOf(zone.iana, fromMs);
  const startDay = dayNumber(first.y, first.m, first.d);
  const last = wallOf(zone.iana, toMs);
  const endDay = dayNumber(last.y, last.m, last.d);
  const effectiveStart = rule.effectiveintervalstart
    ? dayNumber(...dateParts(zone.iana, rule.effectiveintervalstart))
    : -Infinity;
  const effectiveEnd = rule.effectiveintervalend
    ? dayNumber(...dateParts(zone.iana, rule.effectiveintervalend))
    : Infinity;
  const anchor = Number.isFinite(effectiveStart) ? effectiveStart : startDay;
  for (let dayN = startDay; dayN <= endDay && dayN - startDay < MAX_DAYS; dayN += 1)
    appendPatternDay(store, rule, zone, recurrence, {
      anchor,
      effectiveStart,
      effectiveEnd,
      calendarId,
      fromMs,
      toMs,
      depth,
      dayN,
      blocks,
    });
}

function appendPatternDay(
  store,
  rule,
  zone,
  recurrence,
  { anchor, effectiveStart, effectiveEnd, calendarId, fromMs, toMs, depth, dayN, blocks },
) {
  if (dayN < effectiveStart || dayN > effectiveEnd) return;
  const wall = fromDayNumber(dayN);
  if (!dayMatches(recurrence, anchor, dayN, wall)) return;
  const midnight = utcFromWall(zone.iana, Date.UTC(wall.y, wall.m - 1, wall.d));
  if (rule.innercalendarid) {
    const dayFrom = Math.max(fromMs, midnight);
    const dayTo = Math.min(toMs, midnight + DAY);
    if (dayFrom < dayTo)
      blocks.push(...expandRules(store, idOf(rule.innercalendarid), dayFrom, dayTo, midnight, depth + 1));
    return;
  }
  const startMs = midnight + Number(rule.offset ?? 0) * MIN;
  const endMs = startMs + Number(rule.duration ?? 0) * MIN;
  if (startMs < toMs && fromMs < endMs) blocks.push({ startMs, endMs, rule, calendarId });
}

// Blocks from a lower rank trim the higher-rank blocks they cover (the rank direction is a guess).
function calendarBlocks(store, calendarId, fromMs, toMs) {
  return trimByRank(expandRules(store, calendarId, fromMs, toMs));
}

// The blocks of each rank minus the spans of the lower ranks. A block that ends before it starts covers no time, so it is
// not a lower-rank span (piecesAgainst drops it). An optional work object counts the comparisons made.
export function trimByRank(blocks, work = null) {
  const out = [];
  let covered = [];
  const ranks = [...new Set(blocks.map((block) => Number(block.rule.rank ?? 0)))].sort((a, b) => a - b);
  for (const rank of ranks) {
    const layer = blocks.filter((block) => Number(block.rule.rank ?? 0) === rank);
    const pieces = piecesAgainst(
      layer.map((block) => [block.startMs, block.endMs]),
      covered,
      work,
    );
    layer.forEach((block, index) => {
      for (const [startMs, endMs] of pieces[index]) out.push({ ...block, startMs, endMs });
    });
    covered = covered.concat(layer.map((block) => [block.startMs, block.endMs]));
  }
  return out.sort((left, right) => left.startMs - right.startMs);
}

// The spans [start, end) in ms minus the cut spans: the pieces left, in the order of the spans, as one sweep. Malformed
// spans are normalised: a cut that ends before it starts is dropped and removes no time. A span that ends before it starts
// is removed only by a cut that starts before its end and ends after its start (emptyPieces); otherwise it is kept as given.
export function subtractSpans(spans, cuts, work = null) {
  return piecesAgainst(spans, cuts, work).flat();
}

// The pieces each span keeps outside the cut spans, by the span's index. The spans are swept in start order against the cuts,
// merged into disjoint ones, with pointers that only move forward. A cut that ends before it starts names no time to remove,
// so it is dropped before the sweep.
function piecesAgainst(spans, cuts, work) {
  const live = cuts.filter(([startMs, endMs]) => endMs >= startMs);
  const pieces = new Array(spans.length);
  const positive = [...spans.keys()].filter((index) => spans[index][1] > spans[index][0]);
  const empty = [...spans.keys()].filter((index) => spans[index][1] <= spans[index][0]);
  emptyPieces(spans, empty, live, pieces, work);
  const merged = mergeSpans(live.filter(([startMs, endMs]) => endMs > startMs).toSorted((a, b) => a[0] - b[0]));
  const points = [
    ...new Set(live.filter(([startMs, endMs]) => endMs === startMs).map(([startMs]) => startMs)),
  ].toSorted((a, b) => a - b);
  const order = positive.toSorted((a, b) => spans[a][0] - spans[b][0] || a - b);
  const cursor = { span: 0, point: 0 };
  for (const index of order) {
    const [startMs, endMs] = spans[index];
    pieces[index] = piecesOf({ startMs, endMs }, { spans: merged, points, cursor, work });
  }
  return pieces;
}

// A span that ends at or before it starts is removed by a cut only when one cut alone starts before its end and ends after its
// start (the pairwise cut tests each cut on its own). Those spans are swept by end against the cuts by start, with the largest
// end among the cuts that start before the span ends.
function emptyPieces(spans, indexes, cuts, pieces, work) {
  const byStart = cuts.toSorted((a, b) => a[0] - b[0]);
  const reach = [];
  for (const [, endMs] of byStart) reach.push(Math.max(endMs, reach.at(-1) ?? endMs));
  let known = 0;
  for (const index of indexes.toSorted((a, b) => spans[a][1] - spans[b][1] || a - b)) {
    const [startMs, endMs] = spans[index];
    const before = known;
    while (known < byStart.length && byStart[known][0] < endMs) known += 1;
    if (work) work.comparisons += 1 + (known - before);
    pieces[index] = known > 0 && reach[known - 1] > startMs ? [] : [[startMs, endMs]];
  }
}

// Positive spans sorted by start, merged where they overlap or touch: disjoint and ascending.
function mergeSpans(sorted) {
  const merged = [];
  for (const [startMs, endMs] of sorted) {
    const last = merged.at(-1);
    if (last && startMs <= last[1]) last[1] = Math.max(last[1], endMs);
    else merged.push([startMs, endMs]);
  }
  return merged;
}

// The pieces of one block that the merged spans and the points strictly inside it leave. The cursors move past the spans
// and points that end or fall before the block, which holds for every later block since the blocks are swept in start order.
function piecesOf(block, { spans, points, cursor, work }) {
  const { startMs, endMs } = block;
  const before = cursor.span + cursor.point;
  while (cursor.span < spans.length && spans[cursor.span][1] <= startMs) cursor.span += 1;
  while (cursor.point < points.length && points[cursor.point] <= startMs) cursor.point += 1;
  let stop = cursor.span;
  while (stop < spans.length && spans[stop][0] < endMs) stop += 1;
  let stopPoint = cursor.point;
  while (stopPoint < points.length && points[stopPoint] < endMs) stopPoint += 1;
  if (work)
    work.comparisons += 1 + cursor.span + cursor.point - before + (stop - cursor.span) + (stopPoint - cursor.point);
  const overlapping = spans.slice(cursor.span, stop);
  const inside = points.slice(cursor.point, stopPoint);
  if (!overlapping.length && !inside.length) return [[startMs, endMs]];
  return splitAt(gapsOf(startMs, endMs, overlapping), inside);
}

// The parts of [startMs, endMs) that the overlapping merged spans, in order, leave.
function gapsOf(startMs, endMs, overlapping) {
  const gaps = [];
  let from = startMs;
  for (const [spanStart, spanEnd] of overlapping) {
    if (spanStart > from) gaps.push([from, spanStart]);
    from = Math.max(from, spanEnd);
  }
  if (from < endMs) gaps.push([from, endMs]);
  return gaps;
}

// Each gap cut at the points strictly inside it, in order.
function splitAt(gaps, points) {
  const pieces = [];
  let next = 0;
  for (const [startMs, endMs] of gaps) {
    while (next < points.length && points[next] <= startMs) next += 1;
    let from = startMs;
    while (next < points.length && points[next] < endMs) {
      pieces.push([from, points[next]]);
      from = points[next];
      next += 1;
    }
    pieces.push([from, endMs]);
  }
  return pieces;
}

// The resource's calendar (systemuser.calendarid), or null when it has none.
const calendarOf = (store, resourceId) => idOf(rowOf(store, 'systemuser', 'systemuserid', resourceId)?.calendarid);

// The spans a resource is available in the window: its Available calendar blocks, or the whole window without a calendar.
function availableSpans(store, resourceId, fromMs, toMs) {
  const calendarId = calendarOf(store, resourceId);
  if (!calendarId) return [[fromMs, toMs]];
  const spans = calendarBlocks(store, calendarId, fromMs, toMs)
    .filter((block) => Number(block.rule.timecode ?? TIME_CODE.Available) === TIME_CODE.Available)
    .map((block) => [block.startMs, block.endMs]);
  return intersect(spans, [[fromMs, toMs]]);
}

// The attendees (resources) of an activity, from its activityparty rows.
const attendeesOf = (store, activityId, logical = 'appointment') =>
  tableOf(store, 'activityparty')
    .filter((row) => belongsToActivity(row, activityId, logical))
    .map((row) => idOf(row.partyid))
    .filter(Boolean);

function setAttendees(store, activityId, attendeeIds, logical = 'appointment') {
  const parties = tableOf(store, 'activityparty');
  for (let i = parties.length - 1; i >= 0; i -= 1)
    if (belongsToActivity(parties[i], activityId, logical)) parties.splice(i, 1);
  for (const partyId of attendeeIds) {
    parties.push({
      activitypartyid: randomUUID(),
      activityid: { id: activityId, logical_name: logical },
      partyid: partyId,
      partyobjecttypecode: 'systemuser',
      participationtypemask: 5,
    });
  }
}

// Conflicts of the given attendees with the window, as ErrorInfo-shaped entries (ErrorInfoList, ResourceList).
function conflictsFor(store, attendeeIds, startMs, endMs, exceptActivity) {
  const errors = [];
  for (const resourceId of attendeeIds) {
    const clash = busyBlocks(store, resourceId, startMs, endMs, exceptActivity);
    if (clash.length) errors.push({ ErrorCode: ERROR_RESOURCE_BUSY, ResourceList: [{ ResourceId: resourceId }] });
  }
  return errors;
}

const validationResult = (activityId, errors) => ({
  ActivityId: activityId,
  TraceInfo: { ErrorInfoList: errors },
  ValidationSuccess: errors.length === 0,
});

// Attendee ids from a body value: an array of GUIDs, references or party objects with partyid.
function attendeeIdsOf(value) {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => idOf(entry?.partyid ?? entry)).filter(Boolean);
}

// The series owned by a master row: its rule, with the master fields the rule lacks.
function seriesRule(fields, master) {
  return {
    recurrencepatterntype: fields.recurrencepatterntype,
    interval: fields.interval ?? 1,
    daysofweekmask: fields.daysofweekmask,
    dayofmonth: fields.dayofmonth,
    monthofyear: fields.monthofyear,
    isnthmonthly: fields.isnthmonthly,
    isnthyearly: fields.isnthyearly,
    instance: fields.instance,
    firstdayofweek: fields.firstdayofweek ?? 0,
    patternstartdate: fields.patternstartdate ?? master.scheduledstart,
    patternendtype: fields.patternendtype ?? END.noEnd,
    occurrences: fields.occurrences,
    patternenddate: fields.patternenddate,
    starttime: fields.starttime ?? master.scheduledstart,
    endtime: fields.endtime ?? master.scheduledend,
    duration: fields.duration,
  };
}

// Creates a series: a rule row, a master row and its attendees. Returns the master row.
function createSeries(store, fields, attendeeIds) {
  const organizationId = organizationRecord(store)?.organizationid ?? ZERO_GUID;
  const ruleid = randomUUID();
  const activityid = randomUUID();
  const master = {
    activityid,
    subject: fields.subject ?? '',
    scheduledstart: fields.starttime ?? fields.patternstartdate,
    scheduledend: fields.endtime,
    duration: fields.duration,
    utcconversiontimezonecode: fields.utcconversiontimezonecode ?? UTC_CODE,
    ruleid,
    deletedexceptionslist: '[]',
    statecode: 0,
    statuscode: 1,
    instancetypecode: INSTANCE.master,
    organizationid: organizationId,
  };
  const rule = { ...seriesRule(fields, master), ruleid, statecode: 0, statuscode: 1 };
  checkRule(rule);
  tableOf(store, 'recurrencerule').push(rule);
  tableOf(store, 'recurringappointmentmaster').push(master);
  setAttendees(store, activityid, attendeeIds, 'recurringappointmentmaster');
  return master;
}

// Validates a rule given as an object or a recurrencerule reference, and returns the description.
function describeRule(rule) {
  const type = checkRule(rule);
  const every = Number(rule.interval ?? 1);
  const names = ['day', 'week', 'month', 'year'];
  return `Every ${every} ${names[type]}${every === 1 ? '' : 's'}`; // Native description wording not known.
}

// ---- operations ----

function operations(api) {
  const { store } = api;
  const write = (fn) => api.change(() => store.transact(fn, { isolated: true }));
  const need = (c, logical, right) => {
    const privilege = privilegeName(right, api.principals.privilegeNoun(logical));
    // A missing privilege reads undefined: only a positive depth grants it.
    const granted = api.principals.privileges(c.user).get(privilege) > 0;
    if (!granted) throw api.principals.deniedError(c.user, privilege, logical);
  };
  const respond = (c, name, payload) => ({
    status: 200,
    body: { '@odata.context': contextUrl(c.origin, c.version, `Microsoft.Dynamics.CRM.${name}Response`), ...payload },
  });
  const now = () => api.clock?.() ?? Date.now();
  // The appointment or series a Book, Reschedule or Validate names: a target id, or a Target / Activities value in the body.
  const targetRow = (c, args) => {
    const id = c.target?.id ?? idOf(args.Target) ?? idOf(args.activityid) ?? idOf(args.id);
    if (!id) throw schedulingInvalid();
    const row =
      rowOf(store, 'appointment', 'activityid', id) ?? rowOf(store, 'recurringappointmentmaster', 'activityid', id);
    if (!row) throw notFound('appointment', id);
    return row;
  };

  return [
    {
      name: 'LocalTimeFromUtcTime',
      kind: 'function',
      binding: 'unbound',
      // ponytail: time zone reads are not privilege-checked; the platform's time zone tables are read-only reference data.
      handle: (c) => {
        const args = argsOf(c);
        const zone = zoneOf(integerOf(args.TimeZoneCode, 'TimeZoneCode'));
        const utc = instantOf(args.UtcTime, 'UtcTime');
        const wall = wallOf(zone.iana, utc);
        const localMs = utc + wall.offset * MIN;
        // The platform answers the zone's wall time with a Z designator, not an offset (recorded native
        // LocalTimeFromUtcTime: code 0 turns 2020-01-01T00:00:00Z into 2019-12-31T12:00:00Z).
        return respond(c, 'LocalTimeFromUtcTime', { LocalTime: `${iso(localMs).slice(0, 19)}Z` });
      },
      csdl: null,
    },
    {
      name: 'GetTimeZoneCodeByLocalizedName',
      kind: 'function',
      binding: 'unbound',
      // Matches the localized standard name, case-insensitive; any other name, a display name included, answers -1
      // (recorded native GetTimeZoneCodeByLocalizedName.absent and .success with a display name).
      handle: (c) => {
        const args = argsOf(c);
        const name = String(args.LocalizedStandardName ?? '');
        if (!name.trim()) throw invalid('LocalizedStandardName is required.');
        const row = tableOf(store, 'timezonelocalizedname').find((entry) => sameId(entry.standardname, name));
        const definition =
          row && rowOf(store, 'timezonedefinition', 'timezonedefinitionid', idOf(row.timezonedefinitionid));
        return respond(c, 'GetTimeZoneCodeByLocalizedName', { TimeZoneCode: definition?.timezonecode ?? -1 });
      },
      csdl: null,
    },
    {
      name: 'GetAllTimeZonesWithDisplayName',
      kind: 'function',
      binding: 'collection',
      entity: 'timezonedefinition',
      // Each definition with its code, version, display name, bias and id, in store order (recorded native
      // GetAllTimeZonesWithDisplayName.success lists them in that column order, by code).
      handle: (c) => ({
        status: 200,
        body: {
          '@odata.context': contextUrl(c.origin, c.version, 'timezonedefinitions'),
          // Every definition names its row version, the number its etag carries (live operations-functions
          // GetAllTimeZonesWithDisplayName.timezonedefinition.success).
          // A retired definition is not listed (the five the organization holds with a retiredorder are absent).
          value: tableOf(store, 'timezonedefinition')
            .filter((row) => !isPositive(row.retiredorder))
            .map((row) => ({
              '@odata.etag': store.etag(row),
              timezonecode: row.timezonecode,
              versionnumber: row.versionnumber ?? Number(/\d+/.exec(store.etag(row))[0]),
              userinterfacename:
                tableOf(store, 'timezonelocalizedname').find(
                  (name) => name.timezonedefinitionid === row.timezonedefinitionid && name.cultureid === LOCALE_EN_US,
                )?.userinterfacename ?? row.userinterfacename,
              bias: currentBias(ZONE_BY_CODE.get(Number(row.timezonecode))) ?? row.bias,
              timezonedefinitionid: row.timezonedefinitionid,
            })),
        },
      }),
      csdl: null,
    },
    {
      name: 'ExpandCalendar',
      kind: 'function',
      binding: 'entity',
      entity: 'calendar',
      // The calendar's blocks overlapping [Start, End): leaf rules and pattern rules, with inner calendars expanded.
      handle: (c) => {
        need(c, 'calendarrule', 'Read');
        const args = argsOf(c);
        const calendarId = c.target?.id;
        if (!rowOf(store, 'calendar', 'calendarid', calendarId)) throw notFound('calendar', calendarId);
        const fromMs = instantOf(args.Start, 'Start');
        const toMs = instantOf(args.End, 'End');
        // Each block in the platform's TimeInfo member order, named by the leaf rule and the calendar that holds it, the
        // codes by their enum member names (live operations-functions ExpandCalendar.calendar.success).
        const result = calendarBlocks(store, calendarId, fromMs, toMs).map(({ startMs, endMs, rule }) => ({
          Start: wholeSeconds(startMs),
          End: wholeSeconds(endMs),
          TimeCode: TIME_CODE_NAMES[rule.timecode ?? 0] ?? rule.timecode,
          SubCode: SUBCODE_NAMES[rule.subcode ?? 0] ?? rule.subcode,
          SourceId: rule.calendarruleid,
          CalendarId: idOf(rule.calendarid) ?? calendarId,
          SourceTypeCode: CALENDAR_RULE_OTC,
          IsActivity: false,
          ActivityStatusCode: -1,
          Effort: double(Number(rule.effort ?? 0)),
          DisplayText: rule.name ?? '',
        }));
        return respond(c, 'ExpandCalendar', { result });
      },
      csdl: null,
    },
    {
      name: 'QuerySchedule',
      kind: 'function',
      binding: 'unbound',
      // Busy blocks of the resource (its appointments and series occurrences). Available is the resource's calendar minus Busy;
      // Unavailable is the window minus Available. A resource with no calendar has Busy blocks only.
      // Whether native splits Available around Busy is a guess.
      handle: (c) => {
        // The schedule is read from the commitment table: an organization without it refuses every call.
        if (!store.state.mappings?.commitment) throw metadataCacheMiss(store, 'commitment', { mapping: 'Platform' });
        need(c, 'appointment', 'Read');
        const args = argsOf(c);
        const resourceId = idOf(args.ResourceId);
        if (!resourceId) throw invalid('ResourceId must be a GUID.');
        const codes = new Set(
          (Array.isArray(args.TimeCodes) ? args.TimeCodes : [args.TimeCodes]).map((code) => {
            if (typeof code === 'number' || /^\d+$/.test(String(code))) return Number(code);
            const name = String(code).replace(/^.*'(\w+)'$/, '$1');
            if (!(name in TIME_CODE)) throw invalid('TimeCodes must be Available, Busy, Unavailable or Filter.');
            return TIME_CODE[name];
          }),
        );
        const fromMs = instantOf(args.Start, 'Start');
        const toMs = instantOf(args.End, 'End');
        const calendarId = calendarOf(store, resourceId);
        const busy = busyBlocks(store, resourceId, fromMs, toMs);
        const available = calendarId ? availableSpans(store, resourceId, fromMs, toMs) : null;
        const info = (startMs, endMs, timeCode, extra) => ({
          ActivityStatusCode: 0,
          CalendarId: null,
          DisplayText: '',
          Effort: 0,
          End: iso(endMs),
          IsActivity: false,
          SourceId: null,
          SourceTypeCode: 0,
          Start: iso(startMs),
          SubCode: 0,
          TimeCode: timeCode,
          ...extra,
        });
        const TimeInfos = [];
        if (codes.has(BUSY)) {
          for (const block of busy) {
            TimeInfos.push({
              ActivityStatusCode: 0,
              CalendarId: null,
              DisplayText: '',
              Effort: 0,
              End: iso(block.endMs),
              IsActivity: true,
              SourceId: block.activityId,
              SourceTypeCode: APPOINTMENT_OTC,
              Start: iso(block.startMs),
              SubCode: SUBCODE_APPOINTMENT,
              TimeCode: BUSY,
            });
          }
        }
        if (available && codes.has(TIME_CODE.Available)) {
          for (const [startMs, endMs] of subtractSpans(
            available,
            busy.map((block) => [block.startMs, block.endMs]),
          )) {
            TimeInfos.push(info(startMs, endMs, TIME_CODE.Available, { CalendarId: calendarId }));
          }
        }
        if (available && codes.has(TIME_CODE.Unavailable)) {
          for (const [startMs, endMs] of subtractSpans([[fromMs, toMs]], available)) {
            TimeInfos.push(info(startMs, endMs, TIME_CODE.Unavailable, { CalendarId: calendarId }));
          }
        }
        return respond(c, 'QuerySchedule', {
          TimeInfos: /* NOSONAR */ TimeInfos.sort(
            // NOSONAR: retain in-place receiver mutation and ordering
            /* NOSONAR: preserve in-place sorting */ (left, right) => Date.parse(left.Start) - Date.parse(right.Start),
          ),
        });
      },
      csdl: null,
    },
    {
      name: 'Search',
      kind: 'function',
      binding: 'unbound',
      // Proposes times when every required resource is free. Free means inside its Available calendar blocks (or the
      // whole window without a calendar) and outside its Busy blocks. ponytail: 15-minute steps. The defaults for Direction
      // and NumberOfResults and the error codes are a guess. The service and resource specification tables are
      // absent natively, so a ServiceId or ResourceSpecId is refused (400 0x80040203).
      signature: { params: [['AppointmentRequest', 'Edm.String']], response: [['SearchResults', 'Edm.String']] },
      handle: (c) => {
        need(c, 'appointment', 'Read');
        const args = argsOf(c);
        const request = args.AppointmentRequest ?? args;
        const requiredResources = Array.isArray(request.RequiredResources) ? request.RequiredResources : [];
        if (request.ServiceId || request.ResourceSpecId || requiredResources.some((entry) => entry?.ResourceSpecId)) {
          throw invalid('Services and resource specifications are not simulated.');
        }
        const durationMs = integerOf(request.Duration, 'Duration') * MIN;
        if (durationMs <= 0) throw invalid('Duration must be at least 1 minute.');
        const fromMs = instantOf(request.SearchWindowStart, 'SearchWindowStart');
        const toMs = instantOf(request.SearchWindowEnd, 'SearchWindowEnd');
        const direction = request.Direction === undefined ? 0 : integerOf(request.Direction, 'Direction');
        if (direction !== 0 && direction !== 1) throw invalid('Direction must be 0 (forward) or 1 (backward).');
        const limit =
          request.NumberOfResults === undefined ? 10 : integerOf(request.NumberOfResults, 'NumberOfResults');
        const resources = requiredResources.map((entry) => {
          const id = idOf(entry?.ResourceId);
          if (!id) throw invalid('ResourceId must be a GUID.');
          const row = rowOf(store, 'systemuser', 'systemuserid', id);
          // The free spans are merged, sorted and without duplicates (disjointSpans), so each proposal start is made once.
          const free = disjointSpans(
            subtractSpans(
              intersect(availableSpans(store, id, fromMs, toMs), [[fromMs, toMs]]),
              busyBlocks(store, id, fromMs, toMs).map((block) => [block.startMs, block.endMs]),
            ),
          );
          return { id, name: row?.fullname ?? id, free };
        });
        if (!resources.length) throw invalid('RequiredResources must name at least one resource.');
        const common = resources.reduce((spans, resource) => intersectSpans(spans, resource.free), [[fromMs, toMs]]);
        const starts = proposalStarts(common, direction, durationMs, limit);
        const Proposals = starts.map((startMs) => ({
          Start: iso(startMs),
          End: iso(startMs + durationMs),
          SiteId: null,
          SiteName: null,
          ProposalParties: resources.map((resource) => ({
            ResourceId: resource.id,
            ResourceSpecId: null,
            DisplayName: resource.name,
            EntityName: 'systemuser',
            EffortRequired: 1,
          })),
        }));
        const busyOnes = resources.filter((resource) => resource.free.length === 0);
        const ResourceList = (busyOnes.length ? busyOnes : resources).map((resource) => ({
          Id: resource.id,
          DisplayName: resource.name,
          EntityName: 'systemuser',
        }));
        const ErrorInfoList = Proposals.length ? [] : [{ ErrorCode: ERROR_RESOURCE_BUSY, ResourceList }];
        return respond(c, 'Search', { SearchResults: { Proposals, TraceInfo: { ErrorInfoList } } });
      },
    },
    {
      name: 'RetrieveExchangeAppointments',
      kind: 'function',
      binding: 'unbound',
      // The platform no longer answers it: any complete request is refused with 405 (recorded native
      // RetrieveExchangeAppointments.absent and .success); a missing parameter is still the required-field refusal.
      signature: {
        params: [
          ['StartDate', 'Edm.DateTimeOffset'],
          ['EndDate', 'Edm.DateTimeOffset'],
        ],
        response: [['BusinessEntityCollection', 'Edm.String']],
      },
      handle: () => {
        throw new DataError('RetrieveExchangeAppointments is no longer supported.', 405, 'InvalidRequest', {
          innerCode: '0x80040315',
        });
      },
    },
    {
      name: 'Book',
      kind: 'action',
      binding: 'unbound',
      // A new appointment or series is written when no attendee conflicts. A conflict answers 200 with ValidationSuccess false
      // and writes nothing. A missing or reversed time fails with the documented 0x80060914.
      handle: async (c) => {
        const args = argsOf(c);
        const isSeries = args.recurrencepatterntype !== undefined;
        need(c, 'appointment', 'Write');
        const attendees = attendeeIdsOf(args.requiredattendees ?? args.RequiredAttendees);
        if (isSeries) {
          const startMs = optionalInstant(args.starttime ?? args.patternstartdate);
          if (startMs === null) throw schedulingInvalid();
          describeRule(args);
          const errors = conflictsFor(store, attendees, startMs, startMs + Number(args.duration ?? 0) * MIN, null);
          if (errors.length)
            return respond(c, 'Book', { Notifications: [], ValidationResult: validationResult(ZERO_GUID, errors) });
          let activityId = null;
          await write(() => {
            activityId = createSeries(store, args, attendees).activityid;
          });
          return respond(c, 'Book', { Notifications: [], ValidationResult: validationResult(activityId, []) });
        }
        const startMs = optionalInstant(args.scheduledstart);
        const endMs = optionalInstant(args.scheduledend);
        if (startMs === null || endMs === null || endMs <= startMs) throw schedulingInvalid();
        const errors = conflictsFor(store, attendees, startMs, endMs, {
          id: idOf(args.activityid),
          logical: 'appointment',
        });
        const activityId = idOf(args.activityid) ?? randomUUID();
        if (errors.length)
          return respond(c, 'Book', { Notifications: [], ValidationResult: validationResult(activityId, errors) });
        await write(() => {
          tableOf(store, 'appointment').push({
            activityid: activityId,
            subject: args.subject ?? '',
            scheduledstart: iso(startMs),
            scheduledend: iso(endMs),
            scheduleddurationminutes: Math.round((endMs - startMs) / MIN),
            statecode: 0,
            statuscode: 1,
            instancetypecode: 0,
          });
          setAttendees(store, activityId, attendees);
        });
        return respond(c, 'Book', { Notifications: [], ValidationResult: validationResult(activityId, []) });
      },
      csdl: null,
    },
    {
      name: 'Reschedule',
      kind: 'action',
      binding: 'unbound',
      // Moves the appointment after the same conflict check as Book; a conflict writes nothing.
      handle: async (c) => {
        const args = argsOf(c);
        need(c, 'appointment', 'Write');
        const row = targetRow(c, args);
        const startMs = optionalInstant(args.scheduledstart ?? args.starttime) ?? Date.parse(row.scheduledstart);
        const endMs = optionalInstant(args.scheduledend ?? args.endtime) ?? Date.parse(row.scheduledend);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) throw schedulingInvalid();
        const logical = 'ruleid' in row ? 'recurringappointmentmaster' : 'appointment';
        const errors = conflictsFor(store, attendeesOf(store, row.activityid, logical), startMs, endMs, {
          id: row.activityid,
          logical,
        });
        if (errors.length)
          return respond(c, 'Reschedule', {
            Notifications: [],
            ValidationResult: validationResult(row.activityid, errors),
          });
        // The transaction may replace the state, so the row is read again inside it.
        await write(() => {
          const current = rowOf(store, logical, 'activityid', row.activityid);
          current.scheduledstart = iso(startMs);
          current.scheduledend = iso(endMs);
          // A series keeps its minutes on the master's duration; an appointment on scheduleddurationminutes.
          const minutes = Math.round((endMs - startMs) / MIN);
          if ('duration' in current) current.duration = minutes;
          else current.scheduleddurationminutes = minutes;
        });
        return respond(c, 'Reschedule', { Notifications: [], ValidationResult: validationResult(row.activityid, []) });
      },
      csdl: null,
    },
    {
      name: 'Validate',
      kind: 'action',
      binding: 'unbound',
      // Verifies that each appointment has available resources for its time. Activities is a collection of references.
      handle: (c) => {
        need(c, 'appointment', 'Read');
        const activities = argsOf(c).Activities;
        if (!Array.isArray(activities)) throw invalid('Activities must be a collection.');
        const Result = activities.map((activity) => {
          // A typed activity of a table without a scheduling processor is refused before any row is read (recorded
          // native Validate.absent with activitypointer).
          const typed = /^#?Microsoft\.Dynamics\.CRM\.(\w+)$/.exec(String(activity?.['@odata.type'] ?? ''))?.[1];
          if (typed && !SCHEDULED_TABLES.has(typed)) throw unsupportedTable('Validate', typed);
          const activityId = idOf(activity);
          const row = rowOf(store, 'appointment', 'activityid', activityId);
          if (!row) throw notFound('activitypointer', activityId);
          const startMs = Date.parse(row.scheduledstart);
          const endMs = Date.parse(row.scheduledend);
          return validationResult(
            activityId,
            conflictsFor(store, attendeesOf(store, activityId), startMs, endMs, {
              id: activityId,
              logical: 'appointment',
            }),
          );
        });
        return respond(c, 'Validate', { Result });
      },
      csdl: null,
    },
    {
      name: 'AddRecurrence',
      kind: 'action',
      binding: 'entity',
      entity: 'appointment',
      // Converts the bound appointment into the first instance of a new series described by Target (a recurringappointmentmaster).
      handle: async (c) => {
        need(c, 'appointment', 'Write');
        const appointment = rowOf(store, 'appointment', 'activityid', c.target?.id);
        if (!appointment) throw notFound('appointment', c.target?.id);
        const fields = { ...argsOf(c).Target };
        let master = null;
        await write(() => {
          const current = rowOf(store, 'appointment', 'activityid', appointment.activityid);
          master = createSeries(
            store,
            { subject: current.subject, starttime: current.scheduledstart, endtime: current.scheduledend, ...fields },
            attendeesOf(store, current.activityid),
          );
          current.seriesid = master.activityid;
          current.instancetypecode = INSTANCE.instance;
        });
        return respond(c, 'AddRecurrence', { ...master });
      },
      csdl: null,
    },
    {
      name: 'CreateInstance',
      kind: 'action',
      binding: 'unbound',
      // Materialises the next Count unexpanded occurrences of the series as instance rows. SeriesCanBeExpanded is true while
      // occurrences remain beyond the materialised ones.
      handle: async (c) => {
        need(c, 'appointment', 'Write');
        const args = argsOf(c);
        const count = integerOf(args.Count, 'Count');
        if (count < 1) throw invalid('Count must be at least 1.');
        const id = idOf(args.Target) ?? c.target?.id;
        const master = rowOf(store, 'recurringappointmentmaster', 'activityid', id);
        if (!master) throw notFound('recurringappointmentmaster', id);
        const horizon = Date.parse('2100-01-01T00:00:00Z');
        const pending = seriesOccurrences(store, master, 0, horizon).filter((occurrence) => !occurrence.materialized);
        const chosen = pending.slice(0, count);
        await write(() => {
          for (const occurrence of chosen) {
            const instanceId = randomUUID();
            tableOf(store, 'appointment').push({
              activityid: instanceId,
              subject: master.subject ?? '',
              scheduledstart: iso(occurrence.startMs),
              scheduledend: iso(occurrence.endMs),
              scheduleddurationminutes: Math.round((occurrence.endMs - occurrence.startMs) / MIN),
              seriesid: master.activityid,
              originalstartdate: iso(occurrence.startMs),
              instancetypecode: INSTANCE.instance,
              statecode: 0,
              statuscode: 1,
            });
            setAttendees(store, instanceId, attendeesOf(store, master.activityid, 'recurringappointmentmaster'));
          }
        });
        return respond(c, 'CreateInstance', { SeriesCanBeExpanded: pending.length > chosen.length });
      },
      csdl: null,
    },
    {
      name: 'CreateException',
      kind: 'action',
      binding: 'collection',
      entity: 'recurringappointmentmaster',
      // An instance of a series becomes an exception (IsDeleted false), or is deleted from the series (IsDeleted true, which
      // records the original start in deletedexceptionslist). The series is the Target's seriesid.
      handle: async (c) => {
        need(c, 'appointment', 'Write');
        const args = argsOf(c);
        const target = rowOf(store, 'appointment', 'activityid', idOf(args.Target));
        if (!target) throw notFound('appointment', idOf(args.Target));
        const seriesId = idOf(target.seriesid) ?? idOf(args.seriesid);
        const master = rowOf(store, 'recurringappointmentmaster', 'activityid', seriesId);
        if (!master) throw notFound('recurringappointmentmaster', seriesId);
        const originalMs = instantOf(args.OriginalStartDate, 'OriginalStartDate');
        const isDeleted = args.IsDeleted === true || args.IsDeleted === 'true';
        await write(() => {
          const currentMaster = rowOf(store, 'recurringappointmentmaster', 'activityid', master.activityid);
          const current = rowOf(store, 'appointment', 'activityid', target.activityid);
          if (isDeleted) {
            const list = deletedOccurrences(currentMaster);
            list.add(originalMs);
            currentMaster.deletedexceptionslist = JSON.stringify([...list].map(iso));
            const rows = tableOf(store, 'appointment');
            const index = rows.findIndex(
              (row) =>
                sameId(row.seriesid, currentMaster.activityid) && Date.parse(row.originalstartdate) === originalMs,
            );
            if (index >= 0) rows.splice(index, 1);
          } else {
            current.seriesid = currentMaster.activityid;
            current.originalstartdate = iso(originalMs);
            current.instancetypecode = INSTANCE.exception;
          }
        });
        return respond(c, 'CreateException', { id: isDeleted ? ZERO_GUID : target.activityid });
      },
      csdl: null,
    },
    {
      name: 'DeleteOpenInstances',
      kind: 'action',
      binding: 'unbound',
      // Deletes open instances starting on or after SeriesEndDate, and moves open instances already past to StateOfPastInstances.
      // The past-instance state mapping and the boundary are a guess.
      handle: async (c) => {
        need(c, 'appointment', 'Write');
        const args = argsOf(c);
        const id = idOf(args.Target) ?? c.target?.id;
        const master = rowOf(store, 'recurringappointmentmaster', 'activityid', id);
        if (!master) throw notFound('recurringappointmentmaster', id);
        const endMs = instantOf(args.SeriesEndDate, 'SeriesEndDate');
        const past = integerOf(args.StateOfPastInstances, 'StateOfPastInstances');
        const nowMs = now();
        await write(() => {
          const rows = tableOf(store, 'appointment');
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            const row = rows[i];
            if (!sameId(row.seriesid, master.activityid) || row.statecode !== 0) continue;
            if (Date.parse(row.scheduledstart) >= endMs) rows.splice(i, 1);
            else if (Date.parse(row.scheduledend) < nowMs) row.statecode = past;
          }
        });
        return { status: 204 };
      },
      csdl: null,
    },
    {
      name: 'ValidateRecurrenceRule',
      kind: 'function',
      binding: 'unbound',
      // Target is a recurrencerule reference or the rule's fields. Returns a description when the rule is valid.
      handle: (c) => {
        const target = argsOf(c).Target;
        const stored = rowOf(store, 'recurrencerule', 'ruleid', idOf(target));
        // A Target that names its ruleid is read from the table (recorded native ValidateRecurrenceRule.absent).
        const named = target && typeof target === 'object' ? idOf(target.ruleid) : idOf(target);
        if (named && !stored) throw notFound('recurrencerule', named);
        const rule = stored ?? target;
        if (!rule || typeof rule !== 'object') throw invalid('Target must be a recurrence rule.');
        return respond(c, 'ValidateRecurrenceRule', { Description: describeRule(rule) });
      },
      csdl: null,
    },
  ];
}

function proposalStarts(common, direction, durationMs, limit) {
  const starts = [];
  for (const [s, e] of direction === 0 ? common : [...common].reverse()) {
    if (direction === 0) appendForwardProposals(starts, s, e, durationMs, limit);
    else appendBackwardProposals(starts, s, e, durationMs, limit);
  }
  return starts;
}

function appendForwardProposals(starts, start, end, durationMs, limit) {
  for (let time = Math.ceil(start / STEP) * STEP; time + durationMs <= end && starts.length < limit; time += STEP)
    starts.push(time);
}

function appendBackwardProposals(starts, start, end, durationMs, limit) {
  for (let time = Math.floor((end - durationMs) / STEP) * STEP; time >= start && starts.length < limit; time -= STEP)
    starts.push(time);
}

// ponytail: no CSDL fragments, so these operations are served but absent from $metadata until a client needs them.
export function install(api) {
  for (const op of operations(api)) api.registry.register(op);
  return api.store.transact(() => seedTimeZones(api.store));
}

function reset(api) {
  return api.store.transact(() => seedTimeZones(api.store));
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
function describe() {
  return {
    name: 'dataverse-calendar-messages',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    reason: 'Time zone conversion with IANA zones and on-demand recurrence expansion.',
    operations: [
      {
        name: 'ExpandCalendar',
        level: 'contract',
        reason:
          'Reduced scheduling rules: calendar rules repeat DAILY or WEEKLY only and a series books against its first occurrence.',
      },
      {
        name: 'QuerySchedule',
        level: 'contract',
        reason:
          'Reduced scheduling rules: calendar rules repeat DAILY or WEEKLY only and a series books against its first occurrence.',
      },
      {
        name: 'Search',
        level: 'contract',
        reason:
          'Reduced scheduling rules: calendar rules repeat DAILY or WEEKLY only and a series books against its first occurrence.',
      },
      {
        name: 'Book',
        level: 'contract',
        reason:
          'Reduced scheduling rules: calendar rules repeat DAILY or WEEKLY only and a series books against its first occurrence.',
      },
      {
        name: 'Reschedule',
        level: 'contract',
        reason:
          'Reduced scheduling rules: calendar rules repeat DAILY or WEEKLY only and a series books against its first occurrence.',
      },
      {
        name: 'Validate',
        level: 'contract',
        reason:
          'Reduced scheduling rules: calendar rules repeat DAILY or WEEKLY only and a series books against its first occurrence.',
      },
      {
        name: 'RetrieveExchangeAppointments',
        level: 'behaviour',
        reason: 'Refused as no longer supported, as the platform answers it.',
      },
    ],
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-calendar-messages', install, reset, describe };
