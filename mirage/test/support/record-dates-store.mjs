// A store with record dates for the tests of the moves (record-dates*.test.mjs).
import { DataStore } from '../../lib/data.mjs';
import { createRecordDates } from '../../lib/record-dates.mjs';
import { checkMove, timeSettings } from '../../lib/simulation-settings.mjs';
import { createTimeCalendar } from '../../lib/time-calendar.mjs';

export const NOW = Date.parse('2026-12-10T12:00:00Z');
export const guid = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
export const date = (behavior) => ({ dataverseType: 'datetime', ...(behavior ? { dateTimeBehavior: behavior } : {}) });
export const table = (logicalName, fields = {}, more = {}) => ({
  logicalName,
  entitySet: `${logicalName}s`,
  idColumn: `${logicalName}id`,
  nameColumn: 'x_name',
  fields: { [`${logicalName}id`]: { dataverseType: 'primarykey' }, x_name: { dataverseType: 'nvarchar' }, ...fields },
  relationships: {},
  ...more,
});
export const MAPPINGS = {
  x_request: table('x_request', {
    x_duedate: date('DateOnly'),
    x_visit: date('TimeZoneIndependent'),
    x_seen: date(),
    birthdate: date('DateOnly'),
    scheduledstart: date(),
    scheduledend: date(),
    statecode: { dataverseType: 'state' },
  }),
  x_error: table('x_error', { x_requestid: { dataverseType: 'lookup' } }),
  annotation: { ...table('annotation'), idColumn: 'annotationid' },
  task: { ...table('task'), idColumn: 'activityid' },
};

export async function openDates({ tables = {}, settings, zone = null, packs, mappings = MAPPINGS, ...options } = {}) {
  const store = new DataStore({ state: { mappings, tables, permissions: [] }, ...options });
  await store.init();
  const dates = createRecordDates({
    store,
    settings: settings ? timeSettings(settings) : null,
    calendar: createTimeCalendar({ zone }),
    packs,
  });
  const step = (run) => store.transact(run, { tracked: true, cloneResult: false });
  return {
    store,
    dates,
    rows: (name) => JSON.parse(JSON.stringify([...store.state.tables[name]])),
    tables: () => JSON.parse(JSON.stringify(store.state.tables)),
    apply: (move, now = NOW) =>
      step(() =>
        dates.apply(
          [move].flat().map((entry) => checkMove(entry)),
          { now },
        ),
      ),
    plan: (move, now = NOW) =>
      dates.plan(
        [move].flat().map((entry) => checkMove(entry)),
        { now },
      ),
    undo: (options_) => step(() => dates.undo(options_)),
    start: (now = NOW) => dates.start({ now }),
  };
}
export const requests = (count, values) =>
  Array.from({ length: count }, (_, index) => ({
    x_requestid: guid(index + 1),
    x_name: `Request ${index}`,
    ...values(index),
  }));

/** A repeatable source of random numbers below a limit (mulberry32). */
export function randomNumbers(seed) {
  let state = seed;
  return (limit) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
  };
}
