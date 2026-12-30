import path from 'node:path';
import { expectedKeys } from './close-matches.mjs';

/** Explicit simulation levels apply to every local mutation surface. Omission
 * retains existing ignored-state persistence for older project configurations. */
export const SIMULATION_LEVELS = Object.freeze(['dry-run', 'simulation', 'deep']);

/**
 * Whether a simulation level keeps durable local files (state, blobs, caches, certificates). Only `dry-run` is memory-only;
 * `simulation`, `deep` and the legacy configuration without a level (null) persist. Both hosts decide through this helper.
 */
export const persistentLevel = (level) => level !== 'dry-run';
/** The private state directory of a runtime: the state file's folder at a persistent level, else null (memory only). */
export const stateDirectoryOf = ({ stateFile = null, simulation = null } = {}) =>
  stateFile && persistentLevel(simulation?.level ?? null) ? path.dirname(path.resolve(stateFile)) : null;

export function simulationSettings(value, label = 'simulation') {
  if (value === undefined || value === null) return null;
  // Each refusal names the offending key; the message keeps its "requires level" prefix.
  const levels = SIMULATION_LEVELS.join(', ');
  if (typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${label} requires level: ${levels}. ${label} must be an object such as { level: dry-run }.`);
  const unknown = Object.keys(value).find((key) => key !== 'level');
  if (unknown !== undefined)
    throw new Error(`${label} requires level: ${levels}. Unknown key ${label}.${unknown}: only level is accepted.`);
  if (!SIMULATION_LEVELS.includes(value.level))
    throw new Error(
      `${label} requires level: ${levels}. ${label}.level is ${value.level === undefined ? 'missing' : JSON.stringify(value.level)}.`,
    );
  return { level: value.level };
}

export function simulationReport(settings = null) {
  return {
    level: settings?.level ?? 'local-state',
    legacy: !settings,
    recordPersistence: persistenceFor(settings),
    schemaChanges: !settings || settings.level === 'deep',
    targets: [],
    dirtyRecords: 0,
    ready: true,
    restartRequired: false,
  };
}

function persistenceFor(settings) {
  if (!settings) return 'local-state';
  if (!persistentLevel(settings.level)) return 'memory';
  return 'pack-data-files';
}

// Rules of simulated failures (request-faults.mjs applies them), for any listener. They are checked here because a
// configuration read loads a bounded list of modules (test/settings-contracts.test.mjs), and this one is on it.
const FAULT_KEYS = [
  'table',
  'operation',
  'method',
  'path',
  'share',
  'seed',
  'delayMs',
  'answer',
  'retryAfter',
  'times',
];
export const FAULT_METHODS = Object.freeze(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']);
export const FAULT_ANSWERS = Object.freeze([503, 500, 429, 'timeout', 'drop']);
export const MAX_FAULT_RULES = 50;
export const MAX_FAULT_DELAY_MS = 300000;
const MAX_RETRY_AFTER = 86400;

const isDelay = (ms) => Number.isInteger(ms) && ms >= 0 && ms <= MAX_FAULT_DELAY_MS;

// Only the keys that are set are kept, so a checked list is also valid input.
function faultRule(value, label, operations) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(value))
    if (!FAULT_KEYS.includes(key)) throw new Error(`Unknown ${label} key '${key}'${expectedKeys(FAULT_KEYS)}`);
  const rule = {};
  const read = (key, check) => {
    if (value[key] !== undefined && value[key] !== null) rule[key] = check(value[key], `${label}.${key}`);
  };
  const require = (holds, message) => {
    if (!holds) throw new Error(message);
  };
  const text = (item, at) => {
    require(typeof item === 'string' && item.trim(), `${at} must be non-empty text`);
    return item;
  };
  // One of `values` in any letter case, kept in the spelling of the list.
  const oneOf = (values) => (item, at) => {
    const found = values.find((entry) => String(entry).toLowerCase() === String(item).toLowerCase());
    require(found !== undefined && typeof found === typeof item, `${at} must be one of ${values.join(', ')}`);
    return found;
  };
  const whole = (min, max) => (item, at) => {
    require(Number.isInteger(item) && item >= min && item <= max, `${at} must be an integer from ${min} to ${max}`);
    return item;
  };
  read('table', text);
  read('operation', oneOf(operations));
  read('method', oneOf(FAULT_METHODS));
  read('path', (item, at) => {
    require(typeof item === 'string' && item.startsWith('/'), `${at} must be the start of a URL path, from its /`);
    return item;
  });
  read('share', (item, at) => {
    require(typeof item === 'number' && item >= 0 && item <= 1, `${at} must be a number from 0 to 1`);
    return item;
  });
  read('seed', whole(0, Number.MAX_SAFE_INTEGER));
  read('delayMs', (item, at) => {
    const range = Array.isArray(item) ? item : [item, item];
    require(range.length === 2 &&
      range.every(isDelay) &&
      range[0] <=
        range[1], `${at} must be whole milliseconds from 0 to ${MAX_FAULT_DELAY_MS}, or [lowest, highest] of them`);
    return Array.isArray(item) ? [...item] : item;
  });
  read('answer', oneOf(FAULT_ANSWERS));
  read('retryAfter', whole(0, MAX_RETRY_AFTER));
  read('times', whole(1, Number.MAX_SAFE_INTEGER));
  require(rule.delayMs !== undefined || rule.answer !== undefined, `${label} needs delayMs, answer or both`);
  require(rule.retryAfter === undefined ||
    rule.answer === 503 ||
    rule.answer === 429, `${label}.retryAfter is sent only with answer 503 or 429`);
  return rule;
}

/** The checked rules; `operations` are the names the listener gives to its requests. */
export function faultRules(value, label, { operations }) {
  if (!Array.isArray(value) || value.length > MAX_FAULT_RULES)
    throw new Error(`${label} must be a list of at most ${MAX_FAULT_RULES} rules`);
  return value.map((item, index) => faultRule(item, `${label}[${index}]`, operations));
}

// ---- time: the server's time and the dates of records (mirage/docs/time.md). Reading a catalogue checks the grammar with
// this module; time-calendar.mjs works the texts out.

/** The parts of a duration, in the order a short text writes them. */
const DURATION_UNITS = {
  y: ['years', 1],
  mo: ['months', 1],
  w: ['days', 7],
  d: ['days', 1],
  bd: ['businessDays', 1],
  h: ['ms', 3_600_000],
  m: ['ms', 60_000],
  s: ['ms', 1000],
};
const SHORT_NAMES = Object.keys(DURATION_UNITS);
// The two halves of an ISO 8601 duration, before and after its T.
const ISO_HALVES = [
  [/^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?$/, ['y', 'mo', 'w', 'd']],
  [/^(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/, ['h', 'm', 's']],
];
// A span of more parts than the 8246 years between 1753 and 9999 have seconds is a typing error.
const MAX_AMOUNT = 300_000_000_000;
const quoted = (value) => JSON.stringify(String(value));
const badDuration = (text, reason = '') =>
  new Error(
    `${quoted(text)} is not a duration${reason}. Write units from the largest to the smallest, as in 90s, 10m, 2h, 3d, 2w, 1mo, 1y, 5bd (business days) or 1d12h, or ISO 8601 as in P1DT12H.`,
  );

function shortParts(text, body) {
  const parts = [];
  let last = -1;
  const rest = body.replace(/(\d{1,20})([a-z]{1,20})/gi, (_, amount, unit) => {
    const order = SHORT_NAMES.indexOf(unit.toLowerCase());
    if (order < 0) throw badDuration(text, `: unknown unit ${quoted(unit)}`);
    if (order <= last) throw badDuration(text);
    last = order;
    parts.push([unit.toLowerCase(), Number(amount)]);
    return '';
  });
  if (rest || !parts.length) throw badDuration(text);
  return parts;
}

function isoParts(text, body) {
  const halves = body.toUpperCase().split('T');
  if (halves.length > 2) throw badDuration(text);
  const parts = halves.flatMap((half, at) => {
    const [pattern, names] = ISO_HALVES[at];
    const match = pattern.exec(half);
    if (!half || !match) throw badDuration(text);
    return names.map((name, index) => [name, match[index + 1]]).filter(([, amount]) => amount);
  });
  if (!parts.length) throw badDuration(text);
  return parts.map(([name, amount]) => [name, Number(amount)]);
}

/** A duration text as `{ sign, signed, years, months, days, businessDays, ms }`; every part is a whole number from 0. */
export function parseDuration(text) {
  if (typeof text !== 'string') throw badDuration(text);
  const [, sign, body] = /^([+-]?)(.*)$/s.exec(text.trim());
  const result = {
    sign: sign === '-' ? -1 : 1,
    signed: sign !== '',
    years: 0,
    months: 0,
    days: 0,
    businessDays: 0,
    ms: 0,
  };
  for (const [unit, amount] of /^p/i.test(body) ? isoParts(text, body) : shortParts(text, body)) {
    if (amount > MAX_AMOUNT) throw badDuration(text, ': it is too long');
    const [part, factor] = DURATION_UNITS[unit];
    result[part] += amount * factor;
  }
  return result;
}

const WEEK_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const ANCHORS = [
  'now',
  'today',
  'tomorrow',
  'yesterday',
  ...['Day', 'Week', 'Month', 'Quarter', 'Year'].flatMap((unit) => [`startOf${unit}`, `endOf${unit}`]),
];
const ANCHOR_BY_NAME = new Map([
  ...ANCHORS.map((name) => [name.toLowerCase(), { name }]),
  ...WEEK_DAYS.map((name, weekDay) => [`next ${name}`, { name: 'nextWeekDay', weekDay }]),
]);
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](.+))?$/i;
const ISO_TIME = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,7}))?)?(Z|[+-]\d{2}:\d{2})?$/i;
/** `[year, month, day, hour, minute, second, fraction, zone]` of a date with or without a time, or null. */
function datePartsOf(source) {
  const day = ISO_DAY.exec(source);
  const time = day?.[4] === undefined ? [] : ISO_TIME.exec(day[4]);
  return day && time && [...day.slice(1, 4), ...Array.from({ length: 5 }, (_, index) => time[index + 1])];
}
const badWhen = (text, reason = '') =>
  new Error(
    `${quoted(text)} is not a time${reason}. Write a date (2026-12-31, 2026-12-31T22:00:00Z), a signed duration (+3d, -1h), or now, today, tomorrow, yesterday, startOfMonth, endOfYear, "next monday", each with a time of day (09:00) and signed durations if you like.`,
  );

function isoWhen(text, parts) {
  const [year, month, day, hour, minute, second] = parts.slice(0, 6).map((part) => Number(part ?? 0));
  const wall = new Date(0);
  wall.setUTCFullYear(year, month - 1, day);
  wall.setUTCHours(hour, minute, second, Number((parts[6] ?? '0').padEnd(3, '0').slice(0, 3)));
  if (wall.getUTCMonth() !== month - 1 || wall.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59)
    throw badWhen(text, ': there is no such date or time');
  const zone = parts[7]?.toUpperCase();
  if (!zone) return { wall: wall.getTime() };
  if (zone === 'Z') return { instant: wall.getTime() };
  const offset = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4));
  if (offset > 14 * 60) throw badWhen(text, ': there is no such offset');
  return { instant: wall.getTime() - (zone[0] === '-' ? -offset : offset) * 60_000 };
}

/**
 * The parts of a "when": `{ instant }`, `{ wall }` (no zone given), or `{ anchor, weekDay, time, durations }` with the time of
 * day in minutes (null for none).
 */
export function parseWhenParts(text) {
  if (text instanceof Date) return isoWhen(text, datePartsOf(text.toISOString()));
  if (typeof text !== 'string' || !text.trim()) throw badWhen(text);
  const source = text.trim();
  const iso = datePartsOf(source);
  if (iso) return isoWhen(text, iso);
  const signAt = source.search(/[+-]/);
  const head = (signAt < 0 ? source : source.slice(0, signAt)).trim().replaceAll(/\s+/g, ' ');
  const [, name, hour, minute] = /^(.*?)(?:(?:^| )(\d{1,2}):(\d{2}))?$/.exec(head);
  const anchor = ANCHOR_BY_NAME.get(name.toLowerCase());
  if (name && !anchor) {
    if (/^\d/.test(name) || /^p\d/i.test(name)) throw badWhen(text, `: write +${name} or -${name}`);
    throw badWhen(text);
  }
  if (hour !== undefined && (!anchor || anchor.name === 'now' || Number(hour) > 23 || Number(minute) > 59))
    throw badWhen(text, ': a time of day (00:00 to 23:59) follows a day, as in "tomorrow 09:00"');
  const tail = signAt < 0 ? [] : source.slice(signAt).match(/[+-][^+-]*/g);
  return {
    anchor: anchor?.name ?? 'now',
    weekDay: anchor?.weekDay ?? null,
    time: hour === undefined ? null : Number(hour) * 60 + Number(minute),
    durations: tail.map((part) => parseDuration(part.replaceAll(/\s+/g, ''))),
  };
}

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
function map(value, label, names) {
  if (!isMap(value)) throw new Error(`${label} must be an object`);
  const unknown = Object.keys(value).find((name) => !names.includes(name));
  if (unknown !== undefined) throw new Error(`Unknown setting ${label}.${unknown}. Use ${names.join(', ')}.`);
  return value;
}
function named(label, read) {
  try {
    return read();
  } catch (error) {
    throw new Error(`${label}: ${error.message}`, { cause: error });
  }
}
// YAML reads an unquoted date as a Date.
const whenText = (value, label) => {
  const text = value instanceof Date ? value.toISOString() : value;
  named(label, () => parseWhenParts(text));
  return text.trim();
};
/** The checked "when" text. */
export const checkWhen = (value, label = 'time') => whenText(value, label);

function texts(value, label, pattern, what) {
  if (!Array.isArray(value) || !value.length || value.some((item) => typeof item !== 'string' || !pattern.test(item)))
    throw new Error(`${label} must be a list of ${what}`);
  return [...new Set(value.map((item) => item.toLowerCase()))];
}
const TABLE = /^[a-z_]\w*$/i;
const COLUMN = /^(?:[a-z_]\w*\.)?[a-z_]\w*$/i;
const GUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const column = (value, label) => texts([value], label, TABLE, 'column names')[0];
const AGO_OR_AT = 'needs either ago (such as 10m) or at (such as tomorrow)';
const landing = (value, label) => {
  if (value.column === undefined) throw new Error(`${label}.column must name the date column`);
  if ((value.ago === undefined) === (value.at === undefined)) throw new Error(`${label} ${AGO_OR_AT}`);
  return {
    column: column(value.column, `${label}.column`),
    ...(value.ago === undefined
      ? { at: whenText(value.at, `${label}.at`) }
      : { ago: unsigned(value.ago, `${label}.ago`) }),
  };
};
function unsigned(value, label) {
  const duration = named(label, () => parseDuration(value));
  if (duration.signed) throw new Error(`${label} takes a duration without a sign, such as 10m`);
  return value.trim();
}

const MOVE_KINDS = {
  shift(value, label) {
    if (!named(label, () => parseDuration(value)).signed)
      throw new Error(`${label} needs a direction: write +${String(value).trim()} or -${String(value).trim()}`);
    return value.trim();
  },
  newest(value, label) {
    return landing(map(value, label, ['column', 'ago', 'at']), label);
  },
  at(value, label) {
    map(value, label, ['column', 'ago', 'at', 'keep']);
    if (value.keep !== undefined && typeof value.keep !== 'boolean')
      throw new Error(`${label}.keep must be true or false`);
    return { ...landing(value, label), keep: value.keep ?? false };
  },
  spread(value, label) {
    map(value, label, ['last', 'from', 'to', 'column', 'mode', 'seed']);
    const range = value.from !== undefined || value.to !== undefined;
    if ((value.last === undefined) !== range || (range && (value.from === undefined || value.to === undefined)))
      throw new Error(`${label} needs the window: last (such as 24h), or from and to`);
    if (
      value.seed !== undefined &&
      !(Number.isSafeInteger(value.seed) || (typeof value.seed === 'string' && value.seed))
    )
      throw new Error(`${label}.seed must be a text or a whole number`);
    if (value.mode !== undefined && !['even', 'scale'].includes(value.mode))
      throw new Error(`${label}.mode must be even or scale`);
    return {
      ...(range
        ? { from: whenText(value.from, `${label}.from`), to: whenText(value.to, `${label}.to`) }
        : { last: unsigned(value.last, `${label}.last`) }),
      column: column(value.column ?? 'createdon', `${label}.column`),
      mode: value.mode ?? 'even',
      ...(value.seed === undefined ? {} : { seed: String(value.seed) }),
    };
  },
};
const MOVE_NAMES = ['tables', 'ids', 'filter', 'columns', 'exclude', 'history', ...Object.keys(MOVE_KINDS)];

function historyOf(value, label) {
  if (value === undefined || typeof value === 'boolean') return value ?? true;
  return texts(value, label, TABLE, 'table names');
}

/** Checks the shape of one record move and returns it normalized. Tables, columns and filters are checked against the data. */
export function checkMove(value, label = 'move') {
  map(value, label, MOVE_NAMES);
  const kinds = Object.keys(MOVE_KINDS).filter((kind) => value[kind] !== undefined);
  if (kinds.length !== 1) throw new Error(`${label} needs exactly one of ${Object.keys(MOVE_KINDS).join(', ')}`);
  const [kind] = kinds;
  const tables = value.tables === undefined ? null : texts(value.tables, `${label}.tables`, TABLE, 'table names');
  if (!tables && kind !== 'shift') throw new Error(`${label}.tables must name the tables for ${kind}`);
  if ((value.ids !== undefined || value.filter !== undefined) && tables?.length !== 1)
    throw new Error(`${label}: ids and filter need exactly one table in tables`);
  if (value.filter !== undefined && (typeof value.filter !== 'string' || !value.filter.trim()))
    throw new Error(
      `${label}.filter must be an OData filter, such as "statecode eq 0", or FetchXML, such as <filter>…</filter>`,
    );
  return {
    tables,
    ...(value.ids === undefined ? {} : { ids: texts(value.ids, `${label}.ids`, GUID, 'record ids') }),
    ...(value.filter === undefined ? {} : { filter: value.filter.trim() }),
    ...(value.columns === undefined
      ? {}
      : { columns: texts(value.columns, `${label}.columns`, COLUMN, 'column names') }),
    ...(value.exclude === undefined
      ? {}
      : { exclude: texts(value.exclude, `${label}.exclude`, COLUMN, 'columns (table.column or column)') }),
    history: historyOf(value.history, `${label}.history`),
    [kind]: MOVE_KINDS[kind](value[kind], `${label}.${kind}`),
  };
}

function serverTime(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' || value instanceof Date) {
    const at = whenText(value, label);
    return at.toLowerCase() === 'now' ? null : { at, frozen: false };
  }
  map(value, label, ['at', 'frozen']);
  if (value.frozen !== undefined && typeof value.frozen !== 'boolean')
    throw new Error(`${label}.frozen must be true or false`);
  const at = whenText(value.at ?? 'now', `${label}.at`);
  return at.toLowerCase() === 'now' && !value.frozen ? null : { at, frozen: value.frozen ?? false };
}

const AS_OF = ['start', 'seed', 'never'];
function asOf(value, label) {
  if (value === undefined || value === null) return null;
  const { date, apply = 'start' } =
    isMap(value) && !(value instanceof Date) ? map(value, label, ['date', 'apply']) : { date: value };
  if (!AS_OF.includes(apply)) throw new Error(`${label}.apply must be one of ${AS_OF.join(', ')}`);
  // YAML reads an unquoted date as a Date, and a setting may have been through JSON since.
  const text = String(date instanceof Date ? date.toISOString() : date).replace(/T00:00:00\.000Z$/, '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text))
    throw new Error(`${label} must be the date the data was written for, such as 2026-11-30`);
  return { date: whenText(text, label), apply };
}

const SITUATION = /^[a-z0-9][a-z0-9._-]*$/;
function situation(value, label) {
  map(value, label, ['server', 'records']);
  if (value.server === undefined && value.records === undefined)
    throw new Error(`${label} needs server, records or both`);
  if (value.records !== undefined && (!Array.isArray(value.records) || !value.records.length))
    throw new Error(`${label}.records must be a list of moves`);
  // `server: now` in a situation returns to the real time, so it is kept.
  const server =
    value.server === undefined ? null : (serverTime(value.server, `${label}.server`) ?? { at: 'now', frozen: false });
  return { server, records: (value.records ?? []).map((move, index) => checkMove(move, `${label}.records[${index}]`)) };
}

function timeZone(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !/^[\w+/() .&-]{1,64}$/.test(value.trim()))
    throw new Error(`${label} must be a time zone name, such as Europe/Berlin`);
  return value.trim();
}

/** Validates mirage.time; null when it is unset (contract: mirage/docs/time.md). */
export function timeSettings(value, label = 'mirage.time') {
  if (value === undefined || value === null) return null;
  map(value, label, ['server', 'zone', 'tokens', 'pages', 'asOf', 'exclude', 'situations', 'situation']);
  const tokens = value.tokens ?? 'server';
  if (!['server', 'real'].includes(tokens)) throw new Error(`${label}.tokens must be server or real`);
  const pages = value.pages ?? 'real';
  if (!['server', 'real'].includes(pages)) throw new Error(`${label}.pages must be server or real`);
  const situations = Object.entries(
    isMap(value.situations ?? {}) ? (value.situations ?? {}) : map(value.situations, `${label}.situations`, []),
  );
  for (const [name] of situations)
    if (!SITUATION.test(name))
      throw new Error(`${label}.situations: ${quoted(name)} is not a name; use a-z, 0-9, dot, dash and underscore`);
  // A pack may declare the situation, so its name is looked up when the runtime starts (time-control.mjs).
  if (value.situation !== undefined && value.situation !== null && !SITUATION.test(value.situation))
    throw new Error(`${label}.situation must be the name of a situation`);
  return {
    server: serverTime(value.server, `${label}.server`),
    situation: value.situation ?? null,
    zone: timeZone(value.zone, `${label}.zone`),
    tokens,
    pages,
    asOf: asOf(value.asOf, `${label}.asOf`),
    exclude:
      value.exclude === undefined || value.exclude?.length === 0
        ? []
        : texts(value.exclude, `${label}.exclude`, COLUMN, 'columns (table.column or column)'),
    situations: Object.fromEntries(
      situations.map(([name, item]) => [name, situation(item, `${label}.situations.${name}`)]),
    ),
  };
}
