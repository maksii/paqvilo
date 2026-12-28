// @test-kind compatibility: Microsoft Learn "Behavior and format of the Date and Time column": Date Only and Time-Zone Independent values are the same day and clock everywhere, a User Local value is an instant
// The form API, grid rows, PCF values and the date editor in browser time zones east and west of UTC.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFormClientRuntime } from '../lib/model-driven/client-runtime.mjs';
import { clientDate, storedDate } from '../lib/date-only-format.mjs';

const ZONES = ['UTC', 'Europe/Berlin', 'America/New_York', 'Pacific/Auckland'];
const DATE_ONLY = { name: 'x_day', type: 'date', format: 'date', dateTimeBehavior: 'DateOnly' };
const INDEPENDENT = { name: 'x_clock', type: 'date', format: 'datetime', dateTimeBehavior: 'TimeZoneIndependent' };
const LOCAL = { name: 'x_moment', type: 'date', format: 'datetime', dateTimeBehavior: 'UserLocal' };
const LOCAL_DAY = { name: 'x_localday', type: 'date', format: 'date', dateTimeBehavior: 'UserLocal' };
const EXPORTED_DAY = { name: 'x_exported', type: 'date', format: 'date' };

/** Runs a check once per browser time zone; the process zone stands for the browser's. */
function inZones(t, check, zones = ZONES) {
  const before = process.env.TZ;
  t.after(() => {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  });
  for (const zone of zones) {
    process.env.TZ = zone;
    check(zone);
  }
}
const local = (date) =>
  [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()].join(' ');

function form(record) {
  const baseline = { x_itemid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ...record },
    current = structuredClone(baseline);
  const fields = Object.fromEntries(
    [DATE_ONLY, INDEPENDENT, LOCAL, LOCAL_DAY, EXPORTED_DAY].map((field) => [field.name, field]),
  );
  const runtime = createFormClientRuntime({
    record: current,
    baseline,
    table: { entity: 'x_item', idColumn: 'x_itemid', nameColumn: 'x_name', fields },
    tables: { x_item: { idColumn: 'x_itemid' } },
    form: { clientEvents: [] },
    extensions: { trusted: false },
    read: (name) => current[name] ?? null,
    write: (name, value) => {
      current[name] = value;
    },
    controlNames: (name) => (name ? [name] : Object.keys(fields)),
    controlField: (name) => name,
    controlState: () => undefined,
    environment: { location: { origin: 'http://127.0.0.1:1234', href: 'http://127.0.0.1:1234/main.aspx' } },
  });
  return { current, attribute: (name) => runtime.formContext.getAttribute(name) };
}

test('getValue answers the calendar day and clock of a zone-independent column in every browser zone', (t) => {
  inZones(t, (zone) => {
    const { attribute } = form({
      x_day: '2026-03-05',
      x_exported: '2026-03-05T00:00:00Z',
      x_clock: '2026-03-05T14:30:00Z',
      x_moment: '2026-03-05T14:30:00Z',
    });
    assert.equal(local(attribute('x_day').getValue()), '2026 3 5 0 0', zone);
    assert.equal(local(attribute('x_day').getInitialValue()), '2026 3 5 0 0', zone);
    assert.equal(local(attribute('x_exported').getValue()), '2026 3 5 0 0', zone);
    assert.equal(local(attribute('x_clock').getValue()), '2026 3 5 14 30', zone);
    assert.equal(attribute('x_moment').getValue().toISOString(), '2026-03-05T14:30:00.000Z', zone);
    assert.equal(attribute('x_localday').getValue(), null);
  });
});

test('setValue stores the day and clock the script set, and setting the read value back changes nothing', (t) => {
  inZones(t, (zone) => {
    const { attribute, current } = form({ x_day: '2026-01-01', x_clock: '2026-03-05T14:30:15Z', x_moment: null });
    attribute('x_day').setValue(new Date(2026, 2, 5));
    attribute('x_exported').setValue(new Date(2026, 2, 5, 23, 30));
    attribute('x_moment').setValue(new Date(Date.UTC(2026, 2, 5, 14, 30)));
    assert.equal(current.x_day, '2026-03-05', zone);
    assert.equal(current.x_exported, '2026-03-05', zone);
    assert.equal(current.x_moment, '2026-03-05T14:30:00.000Z', zone);
    attribute('x_clock').setValue(attribute('x_clock').getValue());
    assert.equal(attribute('x_clock').getIsDirty(), false, zone);
    attribute('x_clock').setValue(new Date(2026, 2, 5, 14, 45));
    assert.equal(current.x_clock, '2026-03-05T14:45:00.000Z', zone);
    assert.equal(attribute('x_clock').getIsDirty(), true, zone);
    attribute('x_day').setValue(null);
    assert.equal(current.x_day, null, zone);
    for (const name of ['x_day', 'x_clock', 'x_moment'])
      assert.throws(() => attribute(name).setValue(new Date('no date')), RangeError, `${zone} ${name}`);
    assert.equal(current.x_day, null, zone);
  });
});

test('days on and beside a daylight saving change keep their date and clock', (t) => {
  const days = ['2026-03-08', '2026-03-29', '2026-10-25', '2026-11-01', '0099-12-31', '9999-12-31'];
  inZones(t, (zone) => {
    for (const day of days) assert.equal(storedDate(clientDate(day, DATE_ONLY), DATE_ONLY), day, `${zone} ${day}`);
    for (const clock of ['2026-03-08T04:30:10.120Z', '2026-10-25T23:59:59.000Z'])
      assert.equal(storedDate(clientDate(clock, INDEPENDENT), INDEPENDENT), clock, `${zone} ${clock}`);
  });
});

test('a user-local column shown as a date is an instant: midnight of the day in the user zone', (t) => {
  inZones(t, () => {
    const { attribute, current } = form({ x_localday: '2026-03-04T23:00:00Z' });
    assert.equal(local(attribute('x_localday').getValue()), '2026 3 5 0 0');
    attribute('x_localday').setValue(new Date(2026, 6, 1));
    assert.equal(current.x_localday, '2026-06-30T22:00:00.000Z');
    // Sample data may hold a plain day; it stays that day.
    assert.equal(local(clientDate('2026-03-05', LOCAL_DAY)), '2026 3 5 0 0');
  }, ['Europe/Berlin']);
});
