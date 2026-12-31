import {
  idKey as key,
  idOf,
  argsOf,
  readMessageRecords,
  ref,
  rowOf,
  tablePrivilegeCheck,
  writeMessageRecord,
} from './dataverse-message-context.mjs';
// Simulated Dataverse time zone and calendar messages: LocalTimeFromUtcTime, GetTimeZoneCodeByLocalizedName,
// GetAllTimeZonesWithDisplayName, ExpandCalendar, QuerySchedule, Search, RetrieveExchangeAppointments, Book, Reschedule,
// Validate, AddRecurrence, CreateInstance, CreateException, DeleteOpenInstances and ValidateRecurrenceRule.
//
// Time conversion: natively Windows converts and the timezonerule table is deprecated, so the simulator converts with IANA
// zones (Intl) for every platform time zone code (platform-time-zones.mjs TIME_ZONE_IDS).
// Recurrence expands on demand from the series rule. Materialised instance rows win over generated occurrences.
// ponytail: calendar rules repeat by RRULE FREQ=DAILY or WEEKLY only (other frequencies are refused), a lower rank trims a higher
// one on the same span, and Book on a series validates attendees against the first occurrence only.
import { DataError } from './data-error.mjs';
import { parseEntityReference } from './entity-reference.mjs';
import { belongsToActivity, callerParties, stampActivityAddresses } from './dataverse-activity-parties.mjs';
import { fixedScaleNumeric } from './exact-numeric.mjs';
import { metadataCacheMiss, unsupportedTable } from './dataverse-operation-signatures.mjs';
import { ownerColumns, uuidV5 } from './dataverse-security.mjs';
import { partyListMasks, standardPartyLists } from './dataverse-standard.mjs';
import { organizationRecord } from './organization-context.mjs';
import { contextUrl } from './dataverse-odata.mjs';
import { TIME_ZONE_DEFINITIONS, TIME_ZONE_IDS } from './platform-time-zones.mjs';
import { cloneStateData } from './state-clone.mjs';

const MIN = 60000;
const DAY = 86400000;
const UTC_CODE = 92;
const LOCALE_EN_US = 1033;
const APPOINTMENT = 'appointment';
const SERIES = 'recurringappointmentmaster';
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
// appointment_instancetypecode: Recurring Master, Recurring Instance and Recurring Exception.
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
  bias: null,
  userInterfaceName: TIME_ZONE_DEFINITIONS.find(([platform]) => platform === code)?.[1] ?? standardName,
}));
const ZONE_BY_CODE = new Map(ZONES.map((zone) => [zone.code, zone]));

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
  // Only the fixed reference year and IANA zone enter this calculation. Organization rows keep their own biases.
  if (zone.bias === null) {
    const offsets = Array.from({ length: 12 }, (_, month) => offsetMinutes(zone.iana, Date.UTC(2026, month, 15)));
    zone.bias = -Math.min(...offsets) || 0;
  }
  return zone.bias;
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

// The starts of a series' deleted occurrences (deletedexceptionslist), as the platform writes them (recorded 2026-12-23, two
// runs). States of earlier versions hold a JSON list of dates. Any text can be stored, so an unreadable date is left out.
const DELETED_START = /<originalstartdate>([^<]*)<\/originalstartdate>/g;
function deletedOccurrences(master) {
  const text = String(master.deletedexceptionslist ?? '');
  const starts = text.startsWith('[') ? jsonList(text) : [...text.matchAll(DELETED_START)].map(([, start]) => start);
  return new Set(starts.map((start) => Date.parse(start)).filter(Number.isFinite));
}
function jsonList(text) {
  try {
    return JSON.parse(text);
  } catch {
    return [];
  }
}
function deletedList(starts) {
  const entries = [...starts].map(
    (ms) => `<originalstartdate>${iso(ms).slice(0, 19).replace('T', ' ')}Z</originalstartdate>`,
  );
  return `<deletedexceptionslist>${entries.join('')}</deletedexceptionslist>`;
}

// The recurrence of a series: its rule row, or the pattern columns of a series master written without one (a Web API create).
function ruleOf(store, master) {
  const rule = rowOf(store, 'recurrencerule', 'ruleid', idOf(master.ruleid));
  return rule ?? (master.recurrencepatterntype == null ? null : master);
}

// The start an instance row stands for in its series: the occurrence it was made for, wherever it was moved since.
const occurrenceStart = (row) => Date.parse(row.originalstartdate ?? row.scheduledstart);

const instancesOf = (store, master) =>
  tableOf(store, 'appointment').filter((row) => sameId(row.seriesid, master.activityid));

// The zone, first day (a day number), local time and minutes of a series' occurrences.
function seriesFrame(master, rule) {
  const zone = zoneOf(master.utcconversiontimezonecode ?? UTC_CODE);
  const starttime = rule.starttime ?? rule.patternstartdate;
  const first = wallOf(zone.iana, instantOf(rule.patternstartdate ?? starttime, 'PatternStartDate'));
  const time = wallOf(zone.iana, instantOf(starttime, 'StartTime'));
  return {
    iana: zone.iana,
    firstDay: dayNumber(first.y, first.m, first.d),
    timeMs: (time.hh * 60 + time.mm) * MIN,
    durationMs: Number(rule.duration ?? master.duration ?? 0) * MIN,
  };
}

// Occurrences of a series that overlap [fromMs, toMs), in start order, each made when the caller asks for it: a series
// without an end has thousands. Each is { startMs, endMs, materialized }: materialized marks an occurrence that already has
// an instance or exception row, so callers read that row instead.
function* seriesOccurrences(store, master, fromMs, toMs) {
  const rule = ruleOf(store, master);
  if (!rule) return;
  const { iana, firstDay, timeMs, durationMs } = seriesFrame(master, rule);
  const lastWindow = wallOf(iana, toMs);
  let lastDay = Math.min(dayNumber(lastWindow.y, lastWindow.m, lastWindow.d), firstDay + MAX_DAYS - 1);
  const endType = Number(rule.patternendtype ?? END.noEnd);
  if (endType === END.endDate) lastDay = Math.min(lastDay, dayNumber(...dateParts(iana, rule.patternenddate)));
  const deleted = deletedOccurrences(master);
  const materialized = new Set(instancesOf(store, master).map(occurrenceStart));
  const limit = endType === END.occurrences ? Number(rule.occurrences) : Infinity;
  let index = 0;
  for (let dayN = firstDay; dayN <= lastDay && index < limit; dayN += 1) {
    if (!dayMatches(rule, firstDay, dayN, fromDayNumber(dayN))) continue;
    index += 1;
    // Two days cover every zone's distance from UTC: an earlier occurrence is counted without converting its time.
    if (dayN * DAY + timeMs + durationMs + 2 * DAY < fromMs) continue;
    const startMs = utcFromWall(iana, dayN * DAY + timeMs);
    if (startMs >= toMs) return;
    const endMs = startMs + durationMs;
    if (!deleted.has(startMs) && endMs > fromMs) yield { startMs, endMs, materialized: materialized.has(startMs) };
  }
}

function dateParts(iana, value) {
  const w = wallOf(iana, instantOf(value, 'PatternEndDate'));
  return [w.y, w.m, w.d];
}

// The parties of an activity that do not attend it. The platform adds its regarding record (8) and its owner (9) to every
// activity; a related record (13) is only named. An owner who attends is also the organizer or an attendee. A party without
// a type attends.
const NOT_ATTENDING = new Set([8, 9, 13]);
const attends = (party) => !NOT_ATTENDING.has(Number(party.participationtypemask));
// A completed (1) or cancelled (2) activity takes no time; an open (0) or scheduled (3) one does.
const isOpen = (row) => ![1, 2].includes(Number(row.statecode ?? 0));

// Busy blocks of a resource (an activityparty partyid) in [fromMs, toMs): its appointments, and the unmaterialised occurrences
// of its series. Each block is { activityId, startMs, endMs }; a resource that attends one activity twice has one block.
function busyBlocks(store, resourceId, fromMs, toMs, exceptActivity = null) {
  const blocks = [];
  const seen = new Set();
  for (const party of tableOf(store, 'activityparty')) {
    if (!sameId(party.partyid, resourceId) || !attends(party)) continue;
    const activity = busyActivity(store, party);
    if (!activity) continue;
    const { logical, row } = activity;
    const name = `${logical}:${key(row.activityid)}`;
    if (seen.has(name)) continue;
    seen.add(name);
    if (!isOpen(row) || isExcepted(exceptActivity, logical, row)) continue;
    blocks.push(...activityBlocks(store, logical, row, fromMs, toMs));
  }
  return blocks.sort((left, right) => left.startMs - right.startMs);
}

// The activity being booked or moved does not conflict with itself; the instances of a series are part of it.
const isExcepted = (activity, logical, row) =>
  activity != null &&
  ((activity.logical === logical && sameId(row.activityid, activity.id)) ||
    (activity.logical === SERIES && row.seriesid != null && sameId(row.seriesid, activity.id)));

// The appointment or series of a party, as { logical, row }. An untyped party may name either.
function busyActivity(store, party) {
  const activityId = idOf(party.activityid);
  if (!activityId) return null;
  for (const logical of [APPOINTMENT, SERIES]) {
    // By the store's key index: a resource may attend thousands of activities.
    const mapping = belongsToActivity(party, activityId, logical) && mappingOf(store, logical);
    const row = mapping && store.findByKey(mapping, activityId);
    if (row) return { logical, row };
  }
  return null;
}

function activityBlocks(store, logical, row, fromMs, toMs) {
  const activityId = row.activityid;
  if (logical === SERIES)
    return [...seriesOccurrences(store, row, fromMs, toMs)]
      .filter((occurrence) => !occurrence.materialized)
      .map(({ startMs, endMs }) => ({ activityId, startMs, endMs }));
  const startMs = Date.parse(row.scheduledstart);
  const endMs = Date.parse(row.scheduledend);
  return startMs < toMs && fromMs < endMs ? [{ activityId, startMs, endMs }] : [];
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
// starttime, or inside an inner calendar at its offset on `day`: the matching day { dayN, zone } of the outer rule. A pattern
// rule places a block, or its inner calendar's rules, on each matching day of its effective interval, in its zone or the
// calendar's zone (default UTC); inside an inner calendar, on the outer rule's day only.
function expandRules(store, calendarId, fromMs, toMs, day = null, depth = 0) {
  if (depth > MAX_NEST) return [];
  const calendar = rowOf(store, 'calendar', 'calendarid', calendarId);
  const blocks = [];
  for (const rule of rulesOf(store, calendarId)) {
    if (rule.pattern) {
      const zone = zoneOf(rule.timezonecode ?? calendar?.timezonecode ?? day?.zone.code ?? UTC_CODE);
      blocks.push(...patternBlocks(store, rule, { zone, calendarId, fromMs, toMs, day, depth }));
      continue;
    }
    const block = day ? dayBlock(rule, day) : fixedBlock(rule);
    if (block && overlaps(block, fromMs, toMs)) blocks.push({ ...block, rule, calendarId });
  }
  return blocks;
}

const rulesOf = (store, calendarId) =>
  tableOf(store, 'calendarrule').filter((row) => sameId(idOf(row.calendarid), calendarId));
const overlaps = ({ startMs, endMs }, fromMs, toMs) => startMs < toMs && fromMs < endMs;

// The block of a rule with its own start time.
function fixedBlock(rule) {
  const startMs = rule.starttime ? Date.parse(rule.starttime) : Number.NaN;
  return { startMs, endMs: rule.duration == null ? Date.parse(rule.endtime) : startMs + Number(rule.duration) * MIN };
}

// The block of a rule on a local day. The offset and the duration count minutes of the zone's clock from midnight, so hours
// from 09:00 to 17:00 stay so on a day the clock changes, and an offset past 24 hours is on a later day.
function dayBlock(rule, { dayN, zone }) {
  const offsetMs = Number(rule.offset ?? 0) * MIN;
  const startMs = utcFromWall(zone.iana, dayN * DAY + offsetMs);
  if (!rule.pattern && rule.duration == null && rule.endtime) return { startMs, endMs: Date.parse(rule.endtime) };
  const durationMs = Number(rule.duration ?? 0) * MIN;
  const endMs = utcFromWall(zone.iana, dayN * DAY + offsetMs + durationMs);
  // A start or an end inside the hour a clock skips has no instant of its own: the block keeps its length.
  return { startMs, endMs: endMs > startMs ? endMs : startMs + durationMs };
}

// The minutes from midnight to the latest end of a rule's blocks, through its inner calendars.
function reachOf(store, rule, depth) {
  if (!rule.innercalendarid) return (Number(rule.offset) || 0) + (Number(rule.duration) || 0);
  if (depth >= MAX_NEST) return 0;
  return Math.max(0, ...rulesOf(store, idOf(rule.innercalendarid)).map((inner) => reachOf(store, inner, depth + 1)));
}

function patternBlocks(store, rule, { zone, calendarId, fromMs, toMs, day, depth }) {
  const recurrence = patternOf(rule.pattern);
  const dayAt = (value) => dayNumber(...dateParts(zone.iana, value));
  const firstDay = day?.dayN ?? dayAt(fromMs);
  const effectiveStart = rule.effectiveintervalstart ? dayAt(rule.effectiveintervalstart) : -Infinity;
  const effectiveEnd = rule.effectiveintervalend ? dayAt(rule.effectiveintervalend) : Infinity;
  // Without an effective start the pattern counts from the window's first day.
  const anchor = Number.isFinite(effectiveStart) ? effectiveStart : firstDay;
  // A block of an earlier day may last into the window (a night shift): the days its length covers are read too.
  // ponytail: a block longer than a year is found only from its last year on.
  const earlier = Math.min(366, Math.max(0, Math.floor(reachOf(store, rule, depth) / (24 * 60))) + 1);
  const from = day ? firstDay : Math.max(firstDay - earlier, effectiveStart);
  const to = Math.min(day?.dayN ?? dayAt(toMs), effectiveEnd, firstDay + MAX_DAYS);
  const blocks = [];
  for (let dayN = from; dayN <= to; dayN += 1) {
    if (dayN < effectiveStart || !dayMatches(recurrence, anchor, dayN, fromDayNumber(dayN))) continue;
    if (rule.innercalendarid) {
      blocks.push(...expandRules(store, idOf(rule.innercalendarid), fromMs, toMs, { dayN, zone }, depth + 1));
      continue;
    }
    const block = dayBlock(rule, { dayN, zone });
    if (overlaps(block, fromMs, toMs)) blocks.push({ ...block, rule, calendarId });
  }
  return blocks;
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

// ---- parties ----

const REQUIRED_ATTENDEE = 5;
// The tables a bare party id is looked up in, users first.
const PARTY_TABLES = ['systemuser', 'contact', 'account', 'team', 'queue', 'equipment'];
const PARTY_BIND = /^partyid(?:_\w+)?@odata\.bind$/;
const TYPED = /^#?(?:Microsoft\.Dynamics\.CRM|mscrm)\.(\w+)$/;
const typeOf = (entity) => TYPED.exec(String(entity?.['@odata.type'] ?? ''))?.[1] ?? null;

const mappingOf = (store, name) => {
  try {
    return store.resolveMapping(name);
  } catch {
    return null;
  }
};

// The attendees (resources) of an activity, from its activityparty rows: each once, whatever its number of parties.
function attendeesOf(store, activityId, logical = APPOINTMENT) {
  const parties = tableOf(store, 'activityparty').filter((row) => belongsToActivity(row, activityId, logical));
  return resourceIds(parties);
}
const resourceIds = (parties) => {
  const attending = parties.filter(attends).map((party) => [key(party.partyid), idOf(party.partyid)]);
  return [...new Map(attending.filter(([, id]) => id)).values()];
};

// The columns that name an activity's parties: its collection of them and its party-list columns.
const partyColumns = (logical) => new Set([`${logical}_activity_parties`, ...standardPartyLists(logical)]);
const listed = (value) => (Array.isArray(value) ? value : value?.value);

/**
 * The parties a message's activity columns name, as activityparty values ({ partyid, participationtypemask, addressused }):
 * the activity's collection of parties, each with its own type, and its party-list columns (requiredattendees,
 * optionalattendees, organizer, resources), each with the column's. Null when the columns name no parties at all. A list
 * column replaces the parties of its own type: the others that `stored` ({ logical, row }) has stay.
 */
function partiesIn(api, c, logical, columns, stored = null) {
  const { store } = api;
  const collection = `${logical}_activity_parties`;
  const lists = [];
  const replaced = new Set();
  for (const name of partyColumns(logical)) {
    const entries = listed(columns[name]);
    if (!Array.isArray(entries)) continue;
    const [type = REQUIRED_ATTENDEE] = partyListMasks([name]) ?? [];
    const parties = entries.map((entry) => partyOf(store, entry, type)).filter(Boolean);
    if (name !== collection) {
      replaced.add(type);
      for (const party of parties) party.participationtypemask = type;
    }
    lists.push(parties);
  }
  if (!lists.length) return null;
  // The platform drops a party of a type the activity has no column for.
  const accepted = partyListMasks(standardPartyLists(logical));
  const parties = lists.flat().filter((party) => !accepted || accepted.has(party.participationtypemask));
  // The caller relates the activity to each record it names, as in a write of the activity itself.
  for (const { partyid } of parties)
    if (partyid?.logical_name) allow(api, c, partyid.logical_name, 'appendto', rowOfReference(store, partyid));
  if (!stored || Array.isArray(listed(columns[collection]))) return parties;
  const kept = copiedParties(store, stored.row.activityid, stored.logical);
  return [...parties, ...kept.filter((party) => !replaced.has(Number(party.participationtypemask)))];
}

// One party: an activityparty body (a partyid bind, reference or id), a reference to the record itself, or its bare id.
function partyOf(store, entry, type) {
  const party = entry !== null && typeof entry === 'object' ? entry : {};
  const partyid = partyRecord(store, party, entry);
  if (!partyid && !party.addressused) return null;
  return {
    partyid,
    participationtypemask: Number(party.participationtypemask ?? type),
    ...(party.addressused ? { addressused: party.addressused } : {}),
  };
}

function partyRecord(store, party, entry) {
  const bind = Object.entries(party).find(([name, value]) => PARTY_BIND.test(name) && typeof value === 'string')?.[1];
  if (bind !== undefined) return boundRecord(store, bind);
  const named = party.partyid ?? entry;
  if (named !== null && typeof named === 'object' && typeof named['@odata.id'] === 'string')
    return boundRecord(store, named['@odata.id']);
  const table = named?.logical_name ?? typeOf(named);
  const mapping = table && table !== 'activityparty' ? mappingOf(store, table) : null;
  if (mapping) return existingRecord(store, mapping, idOf(named.id ?? named[mapping.idColumn]));
  const id = idOf(table === 'activityparty' ? null : named);
  if (!id) return null;
  const found = PARTY_TABLES.map((name) => mappingOf(store, name)).find(
    (target) => target && store.findByKey(target, id),
  );
  // An id no table holds stays as it was given: a resource of a fixture without its own row.
  return found ? ref(found.logicalName, id) : id;
}

// The entity set and key a link names: /set(key), set(key) or either after the service's address.
function linkedRecord(link) {
  const path = String(link).replace(/^(?:https?:\/\/[^/]+)?\/?(?:api\/data\/v[\d.]+\/)?/i, '');
  const target = parseEntityReference(path);
  if (!target) throw invalid(`Invalid entity reference '${path}'.`, '0x80048d19');
  return target;
}

function boundRecord(store, link) {
  const target = linkedRecord(link);
  return existingRecord(store, store.resolveMapping(target.set), target.id);
}

function existingRecord(store, mapping, id) {
  const row = id && store.findByKey(mapping, id);
  if (!row) throw notFound(mapping.logicalName, id);
  return ref(mapping.logicalName, row[mapping.idColumn]);
}

const rowOfReference = (store, { id, logical_name: logical }) => store.findByKey(store.resolveMapping(logical), id);

// The parties of an activity as the parties of another one: its attendees, each with its type.
const copiedParties = (store, activityId, logical) =>
  callerParties(store, activityId, logical).map((party) => ({
    partyid: party.partyid,
    participationtypemask: party.participationtypemask ?? REQUIRED_ATTENDEE,
    ...(party.addressused ? { addressused: party.addressused } : {}),
  }));

// Replaces the parties of an activity, except those the platform keeps for it (its owner and regarding record).
async function setParties(api, c, logical, activityId, parties) {
  const { store } = api;
  for (const party of callerParties(store, activityId, logical))
    await store.removeRecordAsync('activityparty', party.activitypartyid, c.identity);
  for (const party of parties) {
    const bound = typeof party.partyid === 'object' ? party.partyid : null;
    const row = await store.createRecordAsync(
      'activityparty',
      {
        ...party,
        partyid: bound,
        partyobjecttypecode: bound?.logical_name ?? 'systemuser',
        activityid: { id: activityId, logical_name: logical },
      },
      c.identity,
    );
    if (!bound && party.partyid)
      rowOf(store, 'activityparty', 'activitypartyid', row.activitypartyid).partyid = party.partyid;
  }
  stampActivityAddresses(store, logical, rowOf(store, logical, 'activityid', activityId), 'activityid', {
    replace: true,
  });
}

// Conflicts of the given attendees with the window, as ErrorInfo-shaped entries (ErrorInfoList, ResourceList). Only the
// scheduling apps find them (their commitment table holds the schedule): without them an attendee who is busy at that hour
// is booked all the same (recorded 2026-12-22, two runs).
function conflictsFor(store, attendeeIds, startMs, endMs, exceptActivity) {
  const errors = [];
  if (!store.state.mappings?.commitment) return errors;
  for (const resourceId of attendeeIds) {
    const clash = busyBlocks(store, resourceId, startMs, endMs, exceptActivity);
    if (clash.length) errors.push({ ErrorCode: ERROR_RESOURCE_BUSY, ResourceList: [{ ResourceId: resourceId }] });
  }
  return errors;
}

const NO_ERRORS = { ErrorInfoList: [] };
// `trace` is the TraceInfo of a success: each message has its own.
const validationResult = (activityId, errors, trace = NO_ERRORS) => ({
  ValidationSuccess: errors.length === 0,
  ActivityId: activityId,
  TraceInfo: errors.length ? { ErrorInfoList: errors } : trace,
});
// The TraceInfo of a rescheduled series: one empty entry (recorded 2026-12-22, two runs).
const SERIES_TRACE = { ErrorInfoList: [{ ErrorCode: '', ResourceList: [] }] };

// ---- series ----

// The recurrence columns a rule and its series master share.
const RULE_COLUMNS = [
  'recurrencepatterntype',
  'interval',
  'daysofweekmask',
  'dayofmonth',
  'monthofyear',
  'isnthmonthly',
  'isnthyearly',
  'instance',
  'firstdayofweek',
  'patternstartdate',
  'patternendtype',
  'occurrences',
  'patternenddate',
  'starttime',
  'endtime',
  'duration',
];
const ruleColumns = (fields) =>
  Object.fromEntries(RULE_COLUMNS.filter((name) => fields[name] != null).map((name) => [name, fields[name]]));
// What an instance has from its series, and a series from the appointment it is made of.
const SHARED_COLUMNS = [
  'subject',
  'description',
  'location',
  'category',
  'subcategory',
  'prioritycode',
  'isalldayevent',
  'regardingobjectid',
];
const sharedColumns = (row) =>
  Object.fromEntries(SHARED_COLUMNS.filter((name) => row[name] != null).map((name) => [name, row[name]]));

/** The window of a new or rescheduled series: its start and end times, or its start and duration. */
function seriesWindow(fields) {
  const startMs = optionalInstant(fields.starttime ?? fields.patternstartdate);
  if (startMs === null) throw schedulingInvalid();
  const endMs = optionalInstant(fields.endtime) ?? startMs + Number(fields.duration ?? 0) * MIN;
  if (endMs < startMs) throw schedulingInvalid();
  return { startMs, endMs };
}

// The rule of a new series with the defaults of what its fields leave out, checked before anything is stored.
function newRule(fields) {
  const { startMs, endMs } = seriesWindow(fields);
  const rule = {
    interval: 1,
    firstdayofweek: 0,
    patternendtype: END.noEnd,
    patternstartdate: iso(startMs),
    starttime: iso(startMs),
    endtime: iso(endMs),
    duration: Math.round((endMs - startMs) / MIN),
    ...ruleColumns(fields),
  };
  checkRule(rule);
  return { rule, startMs, endMs };
}

/**
 * Creates a series: its rule, its master with the fields the caller gave and its parties. `given` is the master's own
 * columns, `carried` what it takes from the appointment it is made of. The caller owns both rows. Returns the master's id;
 * the message expands the series (expandSeries) once its other rows are in place.
 */
async function createSeries(api, c, given, parties, carried = {}) {
  const { rule, startMs, endMs } = newRule(given);
  const activityid = await writeMessageRecord(api, ownInstances(c), SERIES, {
    utcconversiontimezonecode: UTC_CODE,
    ...ownColumns(SERIES, given),
    ...rule,
  });
  const owner = ownerColumns(api.store, rowOf(api.store, SERIES, 'activityid', activityid).ownerid ?? callerRef(c));
  const { ruleid } = await created(api, c, 'recurrencerule', { ...rule, ...owner });
  await updated(api, c, SERIES, activityid, {
    ...carried,
    ruleid: ref('recurrencerule', ruleid),
    scheduledstart: iso(startMs),
    scheduledend: iso(endMs),
    instancetypecode: INSTANCE.master,
  });
  await setParties(api, c, SERIES, activityid, parties);
  return activityid;
}

// Validates a rule given as an object or a recurrencerule reference, and returns the description.
function describeRule(rule) {
  const type = checkRule(rule);
  const every = Number(rule.interval ?? 1);
  const names = ['day', 'week', 'month', 'year'];
  return `Every ${every} ${names[type]}${every === 1 ? '' : 's'}`; // Native description wording not known.
}

// ---- operations ----

// A message's checks, reads and writes run in one transaction: another caller's write cannot come between them, and a refusal
// leaves nothing behind.
const write = (api, fn) => api.change(() => api.store.transact(fn, { isolated: true }));
// Marks the writes of a message that makes or deletes the instances of a series itself: the record hooks leave them alone.
const OWN_INSTANCES = Symbol('own instances');
const ownInstances = (c) => ({ ...c, [OWN_INSTANCES]: true });
const timeOf = (api) => api.clock?.() ?? Date.now();
const callerRef = (c) => ref('systemuser', c.user.systemuserid);
// The caller's right on a row, or on the table without one. A message works on the rows the caller could write directly.
// A create needs the privilege here: the POST of a new activity tests the owner it names, and the instances of a series have
// the series' owner, on whose row the caller's right is checked.
const allow = (api, c, logical, operation, row = undefined) =>
  api.principals.authorize({
    user: c.user,
    entity: logical,
    operation,
    row,
    mapping: api.store.resolveMapping(logical),
    privilegeOnly: operation === 'create',
  });
// Platform columns and rows a message writes itself, after it checked the caller's rights.
const created = (api, c, logical, data) => api.records.createInternal(c, logical, data, { authorized: true });
const updated = (api, c, logical, id, data) => api.records.updateInternal(c, logical, id, data, { authorized: true });
const removed = (api, c, logical, id) => api.records.removeInternal(ownInstances(c), logical, id, { authorized: true });
const respond = (c, name, payload) => ({
  status: 200,
  body: { '@odata.context': contextUrl(c.origin, c.version, `Microsoft.Dynamics.CRM.${name}Response`), ...payload },
});
const scheduled = (c, name, { activityId, errors, trace }) =>
  respond(c, name, { Notifications: [], ValidationResult: validationResult(activityId, errors, trace) });

// Scheduling keeps an appointment's times to the millisecond, the text its own rows have always had; every read answers
// whole seconds.
const keepTimes = (store, activityId, startMs, endMs) =>
  Object.assign(rowOf(store, APPOINTMENT, 'activityid', activityId), {
    scheduledstart: iso(startMs),
    scheduledend: iso(endMs),
  });

// The record an entity argument names: its own key first, since any other column of it may hold an id too.
const targetId = (target) =>
  target !== null && typeof target === 'object'
    ? idOf(target.activityid ?? target.id ?? target['@odata.id'] ?? null)
    : idOf(target);

// The columns of the activity a Book or Reschedule describes: its Target, over the same columns given beside it.
const MESSAGE_ARGUMENTS = new Set(['Target', 'ReturnNotifications', 'RequiredAttendees', 'id']);
function activityColumns(args) {
  const target = args.Target !== null && typeof args.Target === 'object' ? args.Target : {};
  const attendees = args.requiredattendees ?? args.RequiredAttendees;
  return Object.fromEntries(
    Object.entries({ ...args, ...(attendees ? { requiredattendees: attendees } : {}), ...target }).filter(
      ([name]) => !name.startsWith('@') && !MESSAGE_ARGUMENTS.has(name),
    ),
  );
}
// Those the record itself is written with. The parties are rows of their own, and a series' next window follows its rule.
function ownColumns(logical, columns) {
  const parties = partyColumns(logical);
  const skipped = logical === SERIES ? ['scheduledstart', 'scheduledend'] : [];
  return Object.fromEntries(Object.entries(columns).filter(([name]) => !parties.has(name) && !skipped.includes(name)));
}

// The activity table a message's Target is of, or null when it does not say.
function targetTable(store, message, args) {
  const link = args.Target?.['@odata.id'];
  const linked = typeof link === 'string' ? mappingOf(store, linkedRecord(link).set)?.logicalName : null;
  const typed = typeOf(args.Target) ?? linked;
  if (typed && typed !== APPOINTMENT && typed !== SERIES) throw unsupportedTable(message, typed);
  return typed;
}

// The stored appointment or series a message names, as { logical, row }.
function storedActivity(store, id, typed = null) {
  for (const logical of typed ? [typed] : [APPOINTMENT, SERIES]) {
    const row = rowOf(store, logical, 'activityid', id);
    if (row) return { logical, row };
  }
  const logical = typed ?? APPOINTMENT;
  throw new DataError(`Entity '${logical}' With Id = ${id} Does Not Exist`, 404, 'NotFound', {
    id,
    innerCode: '0x80040217',
  });
}

function seriesOf(store, id) {
  const master = id && rowOf(store, SERIES, 'activityid', id);
  if (!master) throw notFound(SERIES, id);
  return master;
}

// The time an activity takes; of a series, its first occurrence's.
function windowOf(store, { logical, row }) {
  const rule = logical === SERIES && row.scheduledstart == null ? ruleOf(store, row) : null;
  if (rule) return seriesWindow(rule);
  return { startMs: Date.parse(row.scheduledstart), endMs: Date.parse(row.scheduledend) };
}

/**
 * Book: a new appointment or series is written when no attendee conflicts. A conflict answers 200 with ValidationSuccess
 * false and writes nothing. An appointment has the window a create of it has: no end ends it at its start, and no times or an
 * end before the start are refused as there (recorded 2026-12-22, two runs). A series without times or with reversed ones
 * fails with the documented 0x80060914.
 */
async function book(api, c) {
  const args = argsOf(c);
  const typed = targetTable(api.store, 'Book', args);
  const columns = activityColumns(args);
  const logical = typed ?? (columns.recurrencepatterntype === undefined ? APPOINTMENT : SERIES);
  allow(api, c, logical, 'create');
  const { startMs, endMs } = logical === SERIES ? newRule(columns) : appointmentWindow(columns);
  const ownId = idOf(columns.activityid);
  const booked = await write(api, async () => {
    const parties = partiesIn(api, c, logical, columns) ?? [];
    const errors = conflictsFor(api.store, resourceIds(parties), startMs, endMs, { id: ownId, logical });
    if (errors.length) return { activityId: ownId ?? ZERO_GUID, errors };
    if (logical === SERIES) {
      const seriesId = await createSeries(api, c, columns, parties);
      await expandSeries(api, c, seriesId);
      return { activityId: seriesId, errors };
    }
    const activityId = await writeMessageRecord(api, c, APPOINTMENT, ownColumns(APPOINTMENT, columns));
    keepTimes(api.store, activityId, startMs, endMs);
    await setParties(api, c, APPOINTMENT, activityId, parties);
    return { activityId, errors };
  });
  return scheduled(c, 'Book', { ...booked, trace: null });
}

// The window of a new appointment. The write refuses an absent or a reversed one, which takes no time here.
function appointmentWindow(columns) {
  const startMs = optionalInstant(columns.scheduledstart);
  const endMs = optionalInstant(columns.scheduledend);
  return { startMs: startMs ?? endMs, endMs: endMs ?? startMs };
}

/** Reschedule: moves an appointment or a series after the conflict check of Book; a conflict writes nothing. */
async function reschedule(api, c) {
  const { store } = api;
  const args = argsOf(c);
  const typed = targetTable(store, 'Reschedule', args);
  const id = c.target?.id ?? targetId(args.Target) ?? idOf(args.activityid) ?? idOf(args.id);
  allow(api, c, typed ?? APPOINTMENT, 'write');
  if (!id) throw schedulingInvalid();
  const moved = await write(api, async () => {
    const activity = storedActivity(store, id, typed);
    const { logical, row } = activity;
    allow(api, c, logical, 'write', row);
    const { activityid, ...columns } = activityColumns(args);
    const window = movedWindow(columns, windowOf(store, activity), logical);
    const parties = partiesIn(api, c, logical, columns, activity);
    const attendees = parties ? resourceIds(parties) : attendeesOf(store, row.activityid, logical);
    const errors = conflictsFor(store, attendees, window.startMs, window.endMs, { id: row.activityid, logical });
    if (errors.length) return { activityId: row.activityid, errors };
    if (logical === SERIES) {
      await rescheduleSeries(api, c, row, { columns, window, parties });
      return { activityId: row.activityid, errors, trace: SERIES_TRACE };
    }
    const times = { scheduledstart: iso(window.startMs), scheduledend: iso(window.endMs) };
    await writeMessageRecord(api, c, APPOINTMENT, { ...ownColumns(APPOINTMENT, columns), ...times }, row.activityid);
    keepTimes(store, row.activityid, window.startMs, window.endMs);
    if (parties) await setParties(api, c, APPOINTMENT, row.activityid, parties);
    return { activityId: row.activityid, errors, trace: null };
  });
  return scheduled(c, 'Reschedule', moved);
}

// A time that is not given stays. A series names its window by starttime and endtime, or by its duration. The refusal of an
// appointment that would end before it starts is recorded (2026-12-23, two runs).
function movedWindow(columns, stored, logical) {
  const startMs = optionalInstant(columns.scheduledstart ?? columns.starttime) ?? stored.startMs;
  const givenEnd = optionalInstant(columns.scheduledend ?? columns.endtime);
  const endMs = givenEnd ?? (columns.duration == null ? stored.endMs : startMs + Number(columns.duration) * MIN);
  if (logical === APPOINTMENT && endMs < startMs)
    throw invalid('scheduled start must be less than or equal to scheduled end');
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) throw schedulingInvalid();
  return { startMs, endMs, moved: startMs !== stored.startMs || endMs !== stored.endMs };
}

/**
 * Reschedules a series (recorded 2026-12-22, two runs). A change of its times or its pattern makes its instances again
 * (regenerateSeries). Any other change is written to the series and to its plain instances. No change writes nothing.
 */
async function rescheduleSeries(api, c, master, { columns, window, parties }) {
  const rule = ruleOf(api.store, master);
  if (!rule) throw schedulingInvalid();
  if (window.moved || patternChanges(master, rule, columns)) {
    await regenerateSeries(api, c, master, { columns, window, parties });
    return;
  }
  if (Object.keys(columns).length) await writeSeriesText(api, c, master, { columns, parties });
}

const WINDOW_COLUMNS = new Set(['starttime', 'endtime', 'duration']);
// Whether the caller names a recurrence column, or the series' time zone, with another value than the series has. A client
// may send every column of the series it read.
function patternChanges(master, rule, columns) {
  const zone = columns.utcconversiontimezonecode;
  if (zone != null && Number(zone) !== Number(master.utcconversiontimezonecode ?? UTC_CODE)) return true;
  return Object.entries(ruleColumns(columns)).some(([name, value]) => {
    if (WINDOW_COLUMNS.has(name)) return false;
    const was = rule[name] ?? master[name];
    if (was == null) return Boolean(value);
    if (name.endsWith('date')) return instantOf(value, name) !== Date.parse(was);
    return String(value) !== String(was);
  });
}

/**
 * Makes the instances of a series again by its new times or pattern. The finished ones stay with a second series, which is
 * canceled and ends with the last of them; every other one is deleted, whatever its state, exceptions too. The new ones
 * follow the new pattern from its first day, past days included. The marks of deleted occurrences stay as they are: they name
 * a start, so an occurrence that has a new start is made again (recorded 2026-12-23, two runs).
 */
async function regenerateSeries(api, c, master, { columns, window, parties }) {
  const { store } = api;
  const stored = ruleOf(store, master);
  const rule = {
    ...ruleColumns(stored),
    ...ruleColumns(columns),
    starttime: iso(window.startMs),
    endtime: iso(window.endMs),
    duration: Math.round((window.endMs - window.startMs) / MIN),
  };
  checkRule(rule);
  const nowMs = timeOf(api);
  const instances = instancesOf(store, master).map((row) => ({ id: row.activityid, row, ...instanceWindow(row) }));
  const finished = instances.filter(({ endMs }) => endMs <= nowMs);
  const replaced = instances.filter((instance) => !finished.includes(instance));
  // Every row is checked before the first one changes, so a refusal leaves the series as it was.
  for (const { row } of finished) allow(api, c, APPOINTMENT, 'write', row);
  for (const { row } of replaced) allow(api, c, APPOINTMENT, 'delete', row);
  allow(api, c, APPOINTMENT, 'create');
  // An occurrence that is over but has no row yet belongs to the finished ones too.
  const unmade = isOpen(master) ? unmadeUntil(api, master, nowMs) : [];
  const kept = [...finished, ...unmade];
  let groupid;
  if (kept.length) {
    allow(api, c, SERIES, 'create');
    groupid = master.groupid ?? ref(SERIES, master.activityid);
    const history = await endedCopy(api, c, master, { groupid, endMs: Math.max(...kept.map(({ endMs }) => endMs)) });
    for (const { id } of finished) await updated(api, c, APPOINTMENT, id, { seriesid: history });
    await makeInstances(api, c, seriesOf(store, history), unmade);
  }
  for (const { id } of replaced) await removed(api, c, APPOINTMENT, id);

  await writeMessageRecord(api, c, SERIES, { ...ownColumns(SERIES, columns), ...rule }, master.activityid);
  const ruleid = idOf(master.ruleid);
  if (ruleid && stored !== master) await updated(api, c, 'recurrencerule', ruleid, rule);
  await updated(api, c, SERIES, master.activityid, {
    scheduledstart: iso(window.startMs),
    scheduledend: iso(window.endMs),
    ...(groupid ? { groupid } : {}),
  });
  if (parties) await setParties(api, c, SERIES, master.activityid, parties);
  await expandSeries(api, c, master.activityid);
}

const instanceWindow = (row) => ({ startMs: Date.parse(row.scheduledstart), endMs: Date.parse(row.scheduledend) });

// The columns of a series that its ended copy has of its own.
const COPY_LEAVES_OUT = new Set([
  'activityid',
  'createdon',
  'createdby',
  'createdonbehalfby',
  'modifiedon',
  'modifiedby',
  'modifiedonbehalfby',
  'overriddencreatedon',
  'importsequencenumber',
  'versionnumber',
  'globalobjectid',
  'ruleid',
]);
/**
 * The second series that keeps the finished instances of a rescheduled one: the series as it was, canceled (2/4) and ended
 * (recorded 2026-12-22, two runs). Both name the same group (Learn "Update a recurring appointment"). Returns its id.
 */
async function endedCopy(api, c, master, { groupid, endMs }) {
  const { store } = api;
  const stored = ruleOf(store, master);
  const parties = copiedParties(store, master.activityid, SERIES);
  const columns = Object.fromEntries(Object.entries(master).filter(([name]) => !COPY_LEAVES_OUT.has(name)));
  const owner = ownerColumns(store, master.ownerid ?? callerRef(c));
  const { ruleid } = await created(api, c, 'recurrencerule', { ...ruleColumns(stored), ...owner });
  const { activityid } = await created(api, c, SERIES, {
    ...cloneStateData(columns),
    ...owner,
    ruleid: ref('recurrencerule', ruleid),
    groupid,
    effectiveenddate: iso(endMs),
    ...CANCELED,
  });
  await setParties(api, c, SERIES, activityid, parties);
  return activityid;
}

// An exception is an instance that was made one, or was moved on its own (Learn "Create a recurring appointment exception":
// "An exception is created when you either update or delete an instance").
const isException = (row) =>
  Number(row.instancetypecode) === INSTANCE.exception || Date.parse(row.scheduledstart) !== occurrenceStart(row);

/**
 * Writes the other columns and the parties of a series, and hands them on to its plain open instances: an exception keeps
 * its own, and so does an instance whose value differs from the series' one.
 */
async function writeSeriesText(api, c, master, { columns, parties }) {
  const { store } = api;
  const before = cloneStateData(Object.fromEntries(SHARED_COLUMNS.map((name) => [name, master[name]])));
  const plain = instancesOf(store, master)
    .filter((row) => isOpen(row) && !isException(row))
    .map((row) => ({ id: row.activityid, row: cloneStateData(row) }));
  const guests = partyText(copiedParties(store, master.activityid, SERIES));
  const invited = plain.filter(({ id }) => partyText(copiedParties(store, id, APPOINTMENT)) === guests);
  const own = ownColumns(SERIES, columns);
  if (Object.keys(own).length) await writeMessageRecord(api, c, SERIES, own, master.activityid);
  if (parties) await setParties(api, c, SERIES, master.activityid, parties);
  const after = seriesOf(store, master.activityid);
  const changed = SHARED_COLUMNS.filter((name) => !sameValue(before[name], after[name]));
  for (const { id, row } of plain) {
    const names = changed.filter((name) => sameValue(row[name], before[name]));
    if (!names.length) continue;
    allow(api, c, APPOINTMENT, 'write', row);
    const data = Object.fromEntries(names.map((name) => [name, after[name] ?? null]));
    await updated(api, c, APPOINTMENT, id, cloneStateData(data));
  }
  for (const { id, row } of parties ? invited : []) {
    allow(api, c, APPOINTMENT, 'write', row);
    await setParties(api, c, APPOINTMENT, id, parties);
  }
}
const valueText = (value) => (value !== null && typeof value === 'object' ? key(value) : String(value ?? ''));
const sameValue = (left, right) => valueText(left) === valueText(right);
const partyText = (parties) =>
  parties
    .map((party) => `${party.participationtypemask}:${key(party.partyid)}:${party.addressused ?? ''}`)
    .toSorted((left, right) => left.localeCompare(right))
    .join();

/**
 * Validate: whether each appointment's or series' attendees are free at its time, itself left out. The time of an appointment is
 * the one the request sends, not the stored one; it and the refusals are recorded (2026-12-23, two runs).
 */
function validate(api, c) {
  const { store } = api;
  tablePrivilegeCheck(api)(c, APPOINTMENT, 'Read');
  const activities = argsOf(c).Activities;
  if (!Array.isArray(activities)) throw invalid('Activities must be a collection.');
  if (!activities.length) throw unsupportedTable('Validate', 'activitypointer');
  const Result = activities.map((activity) => {
    // A typed activity of a table without a scheduling processor is refused before any row is read (recorded
    // native Validate.absent with activitypointer).
    const typed = typeOf(activity);
    if (typed && !SCHEDULED_TABLES.has(typed)) throw unsupportedTable('Validate', typed);
    const id = targetId(activity) ?? idOf(activity);
    if (!id) throw invalid('activityid');
    const sent = typed === SERIES ? null : sentWindow(activity);
    const found = [APPOINTMENT, SERIES]
      .filter((logical) => !typed || typed === logical)
      .map((logical) => ({ logical, row: rowOf(store, logical, 'activityid', id) }))
      .find(({ row }) => row);
    if (!found) throw notFound('activitypointer', id);
    allow(api, c, found.logical, 'read', found.row);
    const { startMs, endMs } = sent ?? windowOf(store, found);
    const attendees = attendeesOf(store, id, found.logical);
    return validationResult(id, conflictsFor(store, attendees, startMs, endMs, { id, logical: found.logical }));
  });
  return respond(c, 'Validate', { Result });
}
function sentWindow(activity) {
  const [startMs, endMs] = ['scheduledstart', 'scheduledend'].map((name) => {
    const ms = optionalInstant(activity[name]);
    if (ms === null) throw invalid(name);
    return ms;
  });
  if (endMs < startMs)
    throw invalid(
      `TimeInterval start time should be before end time. Start: ${invariantTime(startMs)}, End: ${invariantTime(endMs)}`,
    );
  return { startMs, endMs };
}
// MM/dd/yyyy HH:mm:ss, in UTC.
function invariantTime(ms) {
  const [year, month, day, time] = iso(ms).split(/[-T.]/);
  return `${month}/${day}/${year} ${time}`;
}

/**
 * AddRecurrence: makes the bound appointment the first instance of a new series that Target (a recurringappointmentmaster)
 * describes. What Target leaves out is the appointment's: its text, regarding record, time and parties. Answers the series.
 */
async function addRecurrence(api, c) {
  const { store } = api;
  allow(api, c, APPOINTMENT, 'write');
  allow(api, c, SERIES, 'create');
  const seriesId = await write(api, async () => {
    const appointment = rowOf(store, APPOINTMENT, 'activityid', c.target?.id);
    if (!appointment) throw notFound(APPOINTMENT, c.target?.id);
    allow(api, c, APPOINTMENT, 'write', appointment);
    const { activityid, ...given } = activityColumns({ Target: argsOf(c).Target });
    const names = Object.keys(given);
    const carried = Object.fromEntries(
      Object.entries(sharedColumns(appointment)).filter(
        ([name]) =>
          !names.some((other) => other === name || (other.startsWith(`${name}_`) && other.endsWith('@odata.bind'))),
      ),
    );
    const fields = { starttime: appointment.scheduledstart, ...given };
    if (fields.endtime == null && fields.duration == null) fields.endtime = appointment.scheduledend;
    const parties =
      partiesIn(api, c, SERIES, given, { logical: APPOINTMENT, row: appointment }) ??
      copiedParties(store, appointment.activityid, APPOINTMENT);
    const id = await createSeries(api, c, fields, parties, carried);
    await updated(api, c, APPOINTMENT, appointment.activityid, {
      seriesid: id,
      originalstartdate: appointment.scheduledstart,
      instancetypecode: INSTANCE.instance,
    });
    await expandSeries(api, c, id);
    return id;
  });
  const { entitySet } = store.resolveMapping(SERIES);
  const url = new URL(`/api/data/${c.version}/${entitySet}(${seriesId})`, c.origin);
  return { status: 200, body: await readMessageRecords(api, c, url) };
}

/**
 * CreateInstance: makes the next Count occurrences of a series that have no row yet, each with the series' text, regarding
 * record, parties and owner. SeriesCanBeExpanded is true while occurrences of the expansion window remain beyond them. The
 * refusals are recorded (2026-12-23, two runs).
 */
async function createInstance(api, c) {
  const { store } = api;
  const args = argsOf(c);
  const count = integerOf(args.Count, 'Count');
  const { atOnce } = expansionOf(api);
  if (count < 0 || count > atOnce)
    throw invalid(`CreateInstance expected count between 0 and ${atOnce}, received ${count}.`);
  if (count === 0) throw invalid('An unexpected error occurred.', '0x80040216');
  allow(api, c, APPOINTMENT, 'create');
  const SeriesCanBeExpanded = await write(api, async () => {
    const id = targetId(args.Target) ?? c.target?.id;
    const master = id && rowOf(store, SERIES, 'activityid', id);
    if (!master)
      throw new DataError(`Recurring Appointment ${id} not found`, 404, 'NotFound', { innerCode: '0x80040217' });
    allow(api, c, SERIES, 'write', master);
    if (!isOpen(master))
      throw new DataError(notExpandable('StateCode'), 405, 'InvalidRequest', { innerCode: '0x8004023b' });
    if (Number(master.expansionstatecode) === EXPANDED.full)
      throw invalid(notExpandable('ExpansionStateCode'), '0x8004e10b');
    return expandBy(api, c, master, count);
  });
  return respond(c, 'CreateInstance', { SeriesCanBeExpanded });
}
const notExpandable = (column) => `Object with invalid ${column} passed to RecurringAppointmentMaster.CreateInstance`;

const LATEST = Date.parse('2100-01-01T00:00:00Z');
// recurringappointmentmaster_expansionstatecode.
const EXPANDED = { none: 0, partial: 1, full: 2 };
// The instances a series gets, by the organization's own settings where it has them (recorded 2026-12-23, two runs, with these
// values): the occurrences from the past expansion window (months) on. The first ones are made with the series, a system job
// makes the others up to the first occurrence at or after the end of the future window.
const EXPANSION = { pastexpansionwindow: 3, futureexpansionwindow: 12, recurrenceexpansionsynchcreatemax: 15 };
function expansionOf(api) {
  const organization = organizationRecord(api.store);
  const [past, future, atOnce] = Object.entries(EXPANSION).map(([name, fallback]) =>
    isPositive(organization?.[name]) ? Number(organization[name]) : fallback,
  );
  const monthsFromNow = (months) => {
    const date = new Date(timeOf(api));
    date.setUTCMonth(date.getUTCMonth() + months);
    return date.getTime();
  };
  return { fromMs: monthsFromNow(-past), toMs: monthsFromNow(future), atOnce };
}

// The occurrences of the expansion window that have no row yet, at most `most` of them, and whether the series ends there.
function unmadeOccurrences(api, master, most = Infinity) {
  const { fromMs, toMs } = expansionOf(api);
  const unmade = [];
  let beyond = false;
  for (const occurrence of seriesOccurrences(api.store, master, fromMs, LATEST)) {
    if (beyond) return { unmade, ends: false };
    if (!occurrence.materialized) unmade.push(occurrence);
    if (unmade.length >= most) return { unmade, ends: false };
    beyond = occurrence.startMs >= toMs;
  }
  return { unmade, ends: true };
}
const unmadeUntil = (api, master, untilMs) =>
  unmadeOccurrences(api, master).unmade.filter(({ endMs }) => endMs <= untilMs);

// Makes the next `count` instances of a series and stores how far it is expanded. Returns whether any is still to make.
async function expandBy(api, c, master, count, unfinished = null) {
  const { unmade, ends } = unmadeOccurrences(api, master, count + 1);
  // The platform writes them, whatever the caller (a portal visitor, a job) may create itself.
  // The new instances of a canceled series are canceled too (Reschedule, recorded 2026-12-23, two of three runs; the third
  // answered 404 for a system job).
  const state = Number(master.statecode) === CANCELED.statecode ? CANCELED : {};
  await makeInstances(api, { ...c, identity: { ...c.identity, admin: true } }, master, unmade.slice(0, count), state);
  const left = unmade.length > count;
  const finished = ends ? EXPANDED.full : EXPANDED.partial;
  setSeries(api, master.activityid, {
    expansionstatecode: left ? (unfinished ?? master.expansionstatecode ?? EXPANDED.none) : finished,
  });
  return left;
}

// A platform column of a series, which changes the row version only.
function setSeries(api, id, values) {
  const rows = tableOf(api.store, SERIES);
  const index = rows.findIndex((row) => sameId(row.activityid, id));
  if (index >= 0) api.records.systemChangeInternal(SERIES, rows, index, values);
}

/** Makes the first instances of a new or rescheduled series, inside its write, and leaves the others to a system job. */
async function expandSeries(api, c, id) {
  const left = await expandBy(api, c, seriesOf(api.store, id), expansionOf(api).atOnce, EXPANDED.none);
  if (left) expandLater(api, c, id);
}

const EXPANSION_JOB = { name: 'Recurring Series Expansion', operationtype: 35 };
const EXPANSION_BATCH = 50;
function expandLater(api, c, id) {
  const callerId = (c.user ?? c.caller)?.systemuserid;
  // A restart goes on with the occurrences that have no row yet.
  const saved = { work: 'seriesExpansion', input: { id, callerId } };
  const regardingobjectid = ref(SERIES, id);
  const start = async () => {
    try {
      await api.systemJob?.({ ...EXPANSION_JOB, regardingobjectid, callerId, saved }, () =>
        expandWindow(api, saved.input),
      );
    } catch (error) {
      api.log?.('dataverse series expansion job failed', { message: error?.message });
    }
  };
  if (api.store.inTransaction()) api.store.onCommit(start);
  else void start();
}

// The work of the expansion job, in batches, so other requests are answered between them.
async function expandWindow(api, { id, callerId }) {
  const user = api.principals.byId?.(callerId);
  const c = { user, caller: user, identity: { id: callerId } };
  const batch = () =>
    write(api, () => {
      const master = rowOf(api.store, SERIES, 'activityid', id);
      return master && isOpen(master) ? expandBy(api, c, master, EXPANSION_BATCH, EXPANDED.partial) : false;
    });
  while (await batch());
}

// A series that a record write creates is expanded as one that Book makes. One without a complete pattern keeps no instances.
function followSeriesCreate(api, c, mapping, { operation, id }) {
  if (mapping.logicalName !== SERIES || operation !== 'create' || c[OWN_INSTANCES]) return undefined;
  const master = rowOf(api.store, SERIES, 'activityid', id);
  return master && isOpen(master) && hasPattern(api.store, master) ? expandSeries(api, c, id) : undefined;
}
function hasPattern(store, master) {
  const rule = ruleOf(store, master);
  try {
    checkRule(rule ?? {});
    seriesFrame(master, rule);
    return true;
  } catch (error) {
    if (error instanceof DataError) return false;
    throw error;
  }
}

// A deleted instance leaves the start of its occurrence with the series, which does not make it again (recorded 2026-12-23,
// two runs).
function followInstanceDelete(api, c, mapping, { operation, existing }) {
  if (mapping.logicalName !== APPOINTMENT || operation !== 'delete' || c[OWN_INSTANCES]) return;
  const master = existing?.seriesid && rowOf(api.store, SERIES, 'activityid', idOf(existing.seriesid));
  const startMs = occurrenceStart(existing ?? {});
  // An instance without a start stands for no occurrence.
  if (master && Number.isFinite(startMs)) markDeleted(api, master, startMs);
}
const markDeleted = (api, master, startMs) =>
  setSeries(api, master.activityid, { deletedexceptionslist: deletedList(deletedOccurrences(master).add(startMs)) });

// Makes the instance of each occurrence, with the series' text, regarding record, parties and owner. Returns their ids.
async function makeInstances(api, c, master, occurrences, state = {}) {
  const { store } = api;
  const owner = ownerColumns(store, master.ownerid ?? callerRef(c));
  const parties = copiedParties(store, master.activityid, SERIES);
  for (const { startMs, endMs } of occurrences) {
    const { activityid } = await created(api, c, APPOINTMENT, {
      ...sharedColumns(master),
      ...owner,
      scheduledstart: iso(startMs),
      scheduledend: iso(endMs),
      seriesid: master.activityid,
      originalstartdate: iso(startMs),
      instancetypecode: INSTANCE.instance,
      ...state,
    });
    keepTimes(store, activityid, startMs, endMs);
    await setParties(api, c, APPOINTMENT, activityid, parties);
  }
}

/**
 * CreateException (recorded 2026-12-23, two runs): the occurrence of the series that starts at OriginalStartDate becomes an
 * exception with the Target's columns (IsDeleted false), or its instance is deleted and marked (IsDeleted true). Both answer
 * the instance's id. The series is the Target's seriesid, or that of the instance the Target names.
 */
async function createException(api, c) {
  const { store } = api;
  const args = argsOf(c);
  allow(api, c, APPOINTMENT, 'write');
  const originalMs = instantOf(args.OriginalStartDate, 'OriginalStartDate');
  const isDeleted = args.IsDeleted === true || args.IsDeleted === 'true';
  const { activityid: targetKey, seriesid, ...columns } = activityColumns({ Target: args.Target });
  const id = await write(api, async () => {
    const named = rowOf(store, APPOINTMENT, 'activityid', targetId(args.Target) ?? idOf(targetKey));
    const master = rowOf(store, SERIES, 'activityid', idOf(seriesid) ?? idOf(named?.seriesid) ?? idOf(args.seriesid));
    if (!master) throw noOccurrence();
    allow(api, c, SERIES, 'write', master);
    if (deletedOccurrences(master).has(originalMs) && !instanceAt(store, master, originalMs))
      throw invalid('Appointment instance is already deleted.', '0x8004e106');
    const instance = await instanceFor(api, c, master, originalMs);
    if (isDeleted) {
      allow(api, c, APPOINTMENT, 'delete', instance);
      markDeleted(api, master, originalMs);
      await removed(api, c, APPOINTMENT, instance.activityid);
      return instance.activityid;
    }
    allow(api, c, APPOINTMENT, 'write', instance);
    await writeException(api, c, instance.activityid, columns);
    return instance.activityid;
  });
  return respond(c, 'CreateException', { id });
}
const noOccurrence = () =>
  new DataError('Invalid seriesid or original start date.', 500, 'InternalServerError', { innerCode: '0x8004e109' });
const instanceAt = (store, master, originalMs) =>
  instancesOf(store, master).find((row) => occurrenceStart(row) === originalMs);

// The instance of an occurrence, made now when the expansion has not reached it.
async function instanceFor(api, c, master, originalMs) {
  const { store } = api;
  const stored = instanceAt(store, master, originalMs);
  if (stored) return stored;
  const nearby = [...seriesOccurrences(store, master, originalMs, originalMs + 1)];
  const occurrence = nearby.find(({ startMs }) => startMs === originalMs);
  if (!occurrence) throw noOccurrence();
  allow(api, c, APPOINTMENT, 'create');
  await makeInstances(api, c, master, [occurrence]);
  return instanceAt(store, master, originalMs);
}

// The columns and parties the Target names; a time it leaves out stays.
async function writeException(api, c, id, columns) {
  const row = rowOf(api.store, APPOINTMENT, 'activityid', id);
  const window = movedWindow(columns, instanceWindow(row), APPOINTMENT);
  const parties = partiesIn(api, c, APPOINTMENT, columns, { logical: APPOINTMENT, row });
  const times = { scheduledstart: iso(window.startMs), scheduledend: iso(window.endMs) };
  if (Object.keys(columns).length)
    await writeMessageRecord(api, c, APPOINTMENT, { ...ownColumns(APPOINTMENT, columns), ...times }, id);
  if (parties) await setParties(api, c, APPOINTMENT, id, parties);
  await updated(api, c, APPOINTMENT, id, { instancetypecode: INSTANCE.exception });
  keepTimes(api.store, id, window.startMs, window.endMs);
}

const CANCELED = { statecode: 2, statuscode: 4 };
// What an open instance that stays becomes by StateOfPastInstances: completed as an exception, or canceled. Every other value
// leaves it as it is (recorded 2026-12-22, two runs).
const PAST_STATES = new Map([
  [1, { statecode: 1, statuscode: 3, instancetypecode: INSTANCE.exception }],
  [2, CANCELED],
]);

/**
 * DeleteOpenInstances ends a series at SeriesEndDate (recorded 2026-12-22, two runs). An instance stays only when its own end
 * is at or before that time. Every later one is deleted, whatever its state and wherever it was moved. The open ones that
 * stay take StateOfPastInstances, and the series is canceled with the end of the last one as its effective end.
 */
async function deleteOpenInstances(api, c) {
  const { store } = api;
  const args = argsOf(c);
  allow(api, c, SERIES, 'write');
  const seriesEndMs = instantOf(args.SeriesEndDate, 'SeriesEndDate');
  const state = PAST_STATES.get(integerOf(args.StateOfPastInstances, 'StateOfPastInstances'));
  await write(api, async () => {
    const master = seriesOf(store, targetId(args.Target) ?? c.target?.id);
    allow(api, c, SERIES, 'write', master);
    const stays = (row) => instanceWindow(row).endMs <= seriesEndMs;
    const rows = instancesOf(store, master);
    // Every row is checked before the first one changes, so a refusal leaves the series as it was.
    for (const row of rows) if (!stays(row)) allow(api, c, APPOINTMENT, 'delete', row);
    for (const row of rows) if (state && stays(row) && isOpen(row)) allow(api, c, APPOINTMENT, 'write', row);
    // An occurrence before the end that has no row yet stays too.
    const unmade = isOpen(master) ? unmadeUntil(api, master, seriesEndMs) : [];
    if (unmade.length) allow(api, c, APPOINTMENT, 'create');
    await makeInstances(api, c, master, unmade);
    const instances = instancesOf(store, master).map((row) => ({
      id: row.activityid,
      open: isOpen(row),
      stays: stays(row),
      endMs: instanceWindow(row).endMs,
    }));
    for (const instance of instances) {
      if (!instance.stays) await removed(api, c, APPOINTMENT, instance.id);
      else if (state && instance.open) await updated(api, c, APPOINTMENT, instance.id, { ...state });
    }
    const ends = instances.filter((instance) => instance.stays).map(({ endMs }) => endMs);
    await updated(api, c, SERIES, master.activityid, {
      ...CANCELED,
      ...(ends.length ? { effectiveenddate: iso(Math.max(...ends)) } : {}),
    });
  });
  return { status: 204 };
}

function operations(api) {
  const { store } = api;
  const need = tablePrivilegeCheck(api);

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
      handle: book.bind(null, api),
      csdl: null,
    },
    {
      name: 'Reschedule',
      kind: 'action',
      binding: 'unbound',
      handle: reschedule.bind(null, api),
      csdl: null,
    },
    {
      name: 'Validate',
      kind: 'action',
      binding: 'unbound',
      handle: validate.bind(null, api),
      csdl: null,
    },
    {
      name: 'AddRecurrence',
      kind: 'action',
      binding: 'entity',
      entity: 'appointment',
      handle: addRecurrence.bind(null, api),
      csdl: null,
    },
    {
      name: 'CreateInstance',
      kind: 'action',
      binding: 'unbound',
      handle: createInstance.bind(null, api),
      csdl: null,
    },
    {
      name: 'CreateException',
      kind: 'action',
      binding: 'collection',
      entity: 'recurringappointmentmaster',
      handle: createException.bind(null, api),
      csdl: null,
    },
    {
      name: 'DeleteOpenInstances',
      kind: 'action',
      binding: 'unbound',
      handle: deleteOpenInstances.bind(null, api),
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
  api.savedJobs = { ...api.savedJobs, seriesExpansion: (input) => expandWindow(api, input) };
  api.recordHooks?.add('afterWrite', (c, mapping, info) => followSeriesCreate(api, c, mapping, info));
  api.recordHooks?.add('beforeWrite', (c, mapping, info) => followInstanceDelete(api, c, mapping, info));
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
