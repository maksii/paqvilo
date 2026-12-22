// The recurrence pattern of a system job (asyncoperation recurrencepattern): the rule parts a hosted environment takes, its
// refusals of the others, and the next run (recorded 2026-12-22, two runs). Only bulk delete jobs recur here. Flow Recurrence
// triggers (flow-triggers.mjs) and the rollup task (dataverse-rollup.mjs) have schedules of their own.
import { DataError } from './data-error.mjs';

const refusal = (message, innerCode) => new DataError(message, 400, 'InvalidRequest', { innerCode });
const invalidRule = (message) => refusal(message, '0x80040246');

const STEP_MS = { MINUTELY: 60_000, HOURLY: 3_600_000, DAILY: 86_400_000, WEEKLY: 7 * 86_400_000 };
const MONTHS = { MONTHLY: 1, YEARLY: 12 };
const MAX_INTERVAL = 2_147_483_647;
const LAST_TIME = Date.UTC(9999, 11, 31, 23, 59, 59); // the last time a Dataverse date holds

function wholeNumber(part, value) {
  const number = /^\+?\d+$/.test(value) ? Number(value) : 0;
  if (number < 1 || number > MAX_INTERVAL)
    throw invalidRule(`${part} part must be an integer between 1 and ${MAX_INTERVAL}.`); // recorded for INTERVAL only
  return number;
}

function frequencyOf(value) {
  const frequency = value.toUpperCase();
  if (!Object.hasOwn(STEP_MS, frequency) && !Object.hasOwn(MONTHS, frequency))
    throw invalidRule(`'${value}' is not a supported frequency`);
  return frequency;
}

/**
 * A RecurrencePattern, or null for an empty one. Part names are case-sensitive.
 * @returns {{ frequency: string, interval: number, count: number | null } | null}
 */
export function parseRecurrence(text) {
  if (text == null || text === '') return null;
  const rule = { frequency: null, interval: 1, count: null };
  let byDay = false;
  for (const part of String(text).split(';')) {
    if (!part.trim()) continue;
    const fragments = part.split('=').map((item) => item.trim());
    if (fragments.length !== 2)
      throw invalidRule(
        `Each rule part must be a name-value pair separated by '='. Actual number of fragments: ${fragments.length}`,
      );
    const [name, value] = fragments;
    if (name === 'FREQ') rule.frequency = frequencyOf(value);
    else if (name === 'INTERVAL') rule.interval = wholeNumber(name, value);
    else if (name === 'COUNT') rule.count = wholeNumber(name, value);
    else if (name === 'BYDAY') byDay = true;
    else throw invalidRule(`'${name}' is not a supported rule part`);
  }
  if (!rule.frequency) throw invalidRule('Recurrence rule must have FREQ part. Actual value pattern.Frequency: None');
  if (byDay && rule.frequency !== 'WEEKLY') {
    const actual = rule.frequency[0] + rule.frequency.slice(1).toLowerCase();
    throw invalidRule(`BYDAY must be used in conjunction with FREQ=WEEKLY. Actual pattern.Frequency: ${actual}`);
  }
  return rule;
}

/** The pattern of a bulk delete, which recurs by days only. */
export function parseBulkDeleteRecurrence(text) {
  const rule = parseRecurrence(text);
  if (!rule || rule.frequency === 'DAILY') return rule;
  throw refusal('Bulk Delete and Duplicate Detection recurrence must be specified as daily.', '0x8004d2a0');
}

// `months` after `at` (epoch ms), cut to the last day of a shorter month.
function monthsAfter(at, months) {
  const next = new Date(at),
    day = next.getUTCDate();
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + months);
  const days = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  return next.setUTCDate(Math.min(day, days));
}

/**
 * The first run after `after` (epoch ms) of a job whose last run was due at `start`, as ISO text, or null beyond the last date
 * Dataverse holds. Missed periods are skipped. Months and years move period by period, so a date cut to the end of a short
 * month keeps the shorter day: yearly from 29 February goes on at 28 February, also in the next leap year.
 */
export function nextOccurrence(start, after, { frequency, interval }) {
  let next = start;
  if (Object.hasOwn(MONTHS, frequency))
    do next = monthsAfter(next, MONTHS[frequency] * interval);
    while (next <= after);
  else {
    const step = STEP_MS[frequency] * interval;
    next += step * Math.max(1, Math.floor((after - start) / step) + 1);
  }
  return next <= LAST_TIME ? new Date(next).toISOString() : null;
}
