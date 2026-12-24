// @test-kind observation: hosted Power Pages captures (2026-12-22 and 2026-12-23, two equal runs each, basic forms that insert and edit, zone cookie of UTC+2): only a round-trip time with seven decimals is taken, and the answer to a post keeps the posted text; restated on invented tables
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { clientRuntime } from '../lib/platform.mjs';
import { visitorZone } from '../lib/portal-visitor-zone.mjs';
import { requiredColumnsSite, submitOrder, SUMMARY } from './support/required-columns-site.mjs';
import { basicForm, rowId, ticketSite } from './support/ticket-forms-site.mjs';

const date = (name, dateTimeBehavior, format) => ({
  name,
  dataverseType: 'datetime',
  type: format === 'DateOnly' ? 'date' : 'datetime-local',
  dateTimeBehavior,
  format,
  label: name,
});
const DAY = date('x_day', 'DateOnly', 'DateOnly');
const FIXED = date('x_fixed', 'TimeZoneIndependent', 'DateAndTime');
const WHEN = date('x_when', 'UserLocal', 'DateAndTime');

const DAY_LOCAL = date('x_daylocal', 'UserLocal', 'DateOnly');
// The cookie the server gave the recorded browser: UTC+2, with summer time.
const ZONE = 'timeZoneCode=130';

// Posted text, stored date, stored time-zone independent time, stored user-local time.
const RECORDED = [
  ['2026-12-22T10:00:00.0000000', '2026-12-22', '2026-12-22T10:00:00.000Z', '2026-12-22T08:00:00.000Z'],
  ['2026-12-22T10:00:00.0000000Z', '2026-12-22', '2026-12-22T10:00:00.000Z', '2026-12-22T10:00:00.000Z'],
  ['2026-12-22T23:30:00.0000000Z', '2026-12-22', '2026-12-22T23:30:00.000Z', '2026-12-22T23:30:00.000Z'],
  ['2026-12-22T00:00:00.0000000+02:00', '2026-12-21', '2026-12-21T22:00:00.000Z', '2026-12-21T20:00:00.000Z'],
  ['2026-12-22T23:30:00.0000000-05:00', '2026-12-23', '2026-12-23T04:30:00.000Z', '2026-12-23T02:30:00.000Z'],
  ['2026-12-22T10:00:00.0000000+02:00', '2026-12-22', '2026-12-22T08:00:00.000Z', '2026-12-22T06:00:00.000Z'],
  ['2026-12-22T01:30:00.0000000+02:00', '2026-12-21', '2026-12-21T23:30:00.000Z', '2026-12-21T21:30:00.000Z'],
];
const REFUSED = [
  '2026-12-22',
  '12/22/2026',
  '12/22/2026 10:00 AM',
  '22/12/2026',
  '2026-12-22 10:00:00',
  '2026-12-22T10:00',
  '2026-12-22T10:00Z',
  'tomorrow',
  '2026-02-30T10:00:00.0000000Z',
  '2026-12-22T10:00:00',
  '2026-12-22T10:00:00Z',
  '2026-12-22T10:00:00.000Z',
  '2026-12-22T10:00:00+02:00',
  '2026-12-22T01:30:00+02:00',
];
const instant = (value) => new Date(value.endsWith('Z') ? value : `${value}Z`).toISOString();
const refusal = (label) => `${label} must have a valid date format. Example: {1}`;

/** The value of the text box a page shows for a column. */
function shown(html, name) {
  const input = html.split('<input ').find((part) => part.includes(`$${name}" type="text"`));
  return / value="([^"]*)"/.exec(input ?? '')?.[1];
}

test('a basic form saves a posted time with seven decimals as each kind of date column holds it', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: [DAY, FIXED, WHEN, DAY_LOCAL] });
  for (const [posted, day, fixed, local] of RECORDED) {
    const { status, html } = await submitOrder(
      app,
      'entityform',
      {
        x_depotcode: 'N-7',
        x_day: posted,
        x_fixed: posted,
        x_when: posted,
        x_daylocal: posted,
      },
      ZONE,
    );
    assert.equal(status, 200);
    assert.match(html, /Order received/, posted);
    const row = orders().at(-1);
    assert.deepEqual(
      [row.x_day, ...[row.x_fixed, row.x_when, row.x_daylocal].map(instant)],
      [day, fixed, local, local],
      posted,
    );
  }
  assert.equal(orders().length, RECORDED.length);
});

test('a text without seven decimals is refused in every kind of date column, saves nothing and stays in the form', async (t) => {
  const columns = [DAY, FIXED, WHEN, DAY_LOCAL];
  const { app, orders } = await requiredColumnsSite(t, { fields: columns });
  for (const posted of REFUSED) {
    const values = Object.fromEntries(columns.map(({ name }) => [name, posted]));
    const { status, html } = await submitOrder(app, 'entityform', { x_depotcode: 'N-7', ...values });
    assert.equal(status, 200, posted);
    assert.ok(html.includes(SUMMARY), posted);
    for (const { name, label } of columns) {
      assert.ok(html.includes(refusal(label)), `${posted} ${name}`);
      assert.equal(shown(html, name), posted);
    }
  }
  assert.deepEqual(orders(), []);
});

// Posted text, then what a user-local column stores with the zone codes 130, 35, 190, 92 and 85.
const CODES = [130, 35, 190, 92, 85];
const BY_ZONE = [
  ['2026-12-22T10:00:00.0000000', ['08:00', '15:00', '04:30', '10:00', '10:00']],
  ['2026-12-22T10:00:00.0000000+02:00', ['06:00', '13:00', '02:30', '08:00', '08:00']],
  ['2026-12-22T10:00:00.0000000Z', ['10:00', '10:00', '10:00', '10:00', '10:00']],
  ['2026-07-15T12:00:00.0000000', ['09:00', '16:00', '06:30', '12:00', '11:00']],
  ['2026-07-15T12:00:00.0000000+02:00', ['07:00', '14:00', '04:30', '10:00', '09:00']],
];
// The local times around the two changes of the hour in code 130: one does not exist, one exists twice.
const AROUND_CHANGES = [
  ['2026-03-29T00:30', '2026-03-28T22:30'],
  ['2026-03-29T03:30', '2026-03-29T01:30'],
  ['2026-03-29T11:30', '2026-03-29T08:30'],
  ['2026-10-25T00:30', '2026-10-24T21:30'],
  ['2026-10-25T01:30', '2026-10-24T22:30'],
  ['2026-10-25T03:30', '2026-10-25T00:30'],
  ['2026-10-25T11:30', '2026-10-25T09:30'],
];
// @test-kind observation: hosted Power Pages capture (2026-12-23, two equal runs): a user-local column reads a time without a Z in the zone of the cookie timeZoneCode, with the summer time of the posted date, and in UTC with empty zone cookies; restated on an invented table
test('a user-local column reads a time without a Z in the zone of the first timeZoneCode cookie', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: [WHEN, DAY_LOCAL] });
  const saves = async (posted, cookie, expected) => {
    await submitOrder(app, 'entityform', { x_depotcode: 'N-7', x_when: posted, x_daylocal: posted }, cookie);
    const { x_when, x_daylocal } = orders().at(-1);
    const both = Array(2).fill(`${expected}:00.000Z`);
    assert.deepEqual([x_when, x_daylocal].map(instant), both, `${posted} ${cookie}`);
  };
  for (const [posted, times] of BY_ZONE) {
    const day = posted.slice(0, 11);
    for (const [index, code] of CODES.entries()) await saves(posted, `timeZoneCode=${code}`, day + times[index]);
    // The first cookie counts, the browser's own do not, and empty ones mean UTC as code 92 does.
    await saves(posted, 'timeZoneCode=130; timeZoneCode=35', day + times[0]);
    await saves(posted, 'timezoneoffset=-120; isDSTSupport=true; timeZoneCode=35', day + times[1]);
    await saves(posted, 'timezoneoffset=; isDSTSupport=; isDSTObserved=; timeZoneCode=', day + times[3]);
  }
  for (const [local, expected] of AROUND_CHANGES) await saves(`${local}:00.0000000`, ZONE, expected);
});

// @test-kind unproven: the recorded rule of code 130 for an hour that the clock skips, applied to a zone west of UTC, whose own skipped hour is not recorded
test('a time in the skipped hour is read with the offset before the change, also west of UTC', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: [WHEN] });
  for (const [posted, expected] of [
    ['2026-03-08T01:30', '2026-03-08T06:30'],
    ['2026-03-08T02:30', '2026-03-08T07:30'],
    ['2026-03-08T03:30', '2026-03-08T07:30'],
    ['2026-11-01T01:30', '2026-11-01T05:30'],
  ]) {
    await submitOrder(app, 'entityform', { x_depotcode: 'N-7', x_when: `${posted}:00.0000000` }, 'timeZoneCode=35');
    assert.equal(instant(orders().at(-1).x_when), `${expected}:00.000Z`, posted);
  }
});

// @test-kind observation: hosted Power Pages capture (2026-12-23, two equal runs): with zone cookies that give no code the time is saved as UTC
test('a user-local column reads UTC when the zone cookies give no code', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: [WHEN] });
  const cookie = 'timeZoneCode=; timezoneoffset=-330; isDSTSupport=true; isDSTObserved=false';
  await submitOrder(app, 'entityform', { x_depotcode: 'N-7', x_when: '2026-12-22T10:00:00.0000000' }, cookie);
  assert.equal(instant(orders()[0].x_when), '2026-12-22T10:00:00.000Z');
});

// @test-kind observation: hosted Power Pages capture (2026-12-23, two equal runs): the zone cookies of a first request count for that same post, and a code that is no number reads as UTC
test('a user-local column uses the code a first request is about to get, and UTC for a code that is no number', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: [WHEN] });
  for (const [cookie, winter, summer] of [
    ['timezoneoffset=300; isDSTSupport=true; isDSTObserved=false', '15:00', '16:00'],
    ['timezoneoffset=-330; isDSTSupport=false; isDSTObserved=false', '04:30', '06:30'],
    ['timezoneoffset=-120; isDSTSupport=false; isDSTObserved=false', '08:00', '10:00'],
    ['timezoneoffset=-330; isDSTSupport=true; isDSTObserved=false', '10:00', '12:00'],
    ['timeZoneCode=abc', '10:00', '12:00'],
    ['', '10:00', '12:00'],
  ])
    for (const [posted, expected] of [
      ['2026-12-22T10:00', `2026-12-22T${winter}`],
      ['2026-07-15T12:00', `2026-07-15T${summer}`],
    ]) {
      await submitOrder(app, 'entityform', { x_depotcode: 'N-7', x_when: `${posted}:00.0000000` }, cookie);
      assert.equal(instant(orders().at(-1).x_when), `${expected}:00.000Z`, `${posted} ${cookie}`);
    }
});

// @test-kind observation: hosted Power Pages capture (2026-12-23, four runs): a post with a zone code that names no zone stores nothing; one run answered 200 with this message, three HTTP 500
test('a user-local column refuses every date when the zone code names no zone', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: [WHEN] });
  for (const posted of ['2026-12-22T10:00:00.0000000', '2026-12-22T10:00:00.0000000Z']) {
    const values = { x_depotcode: 'N-7', x_when: posted };
    const { status, html } = await submitOrder(app, 'entityform', values, 'timeZoneCode=9999');
    assert.equal(status, 200);
    assert.ok(html.includes('Unable to find TimeZoneDefinition with time zone code 9999'), posted);
  }
  assert.deepEqual(orders(), []);
});

// Offset in minutes as the browser reports it, then the code with summer time supported but not in effect, supported and
// in effect, and not supported.
const OFFSET_CODES = [
  [-840, null, 300, null],
  [-825, null, 299, null],
  [-780, 300, 290, null],
  [-765, 299, null, null],
  [-720, 290, 277, 284],
  [-690, null, 274, null],
  [-660, 277, 255, 280],
  [-630, 274, 250, null],
  [-600, 255, 241, 260],
  [-570, 250, null, 245],
  [-540, 241, 227, 235],
  [-525, null, null, 231],
  [-480, 227, 208, 210],
  [-420, 208, 196, 205],
  [-390, null, null, 203],
  [-360, 196, null, 195],
  [-345, null, null, 193],
  [-330, null, null, 190],
  [-300, null, 176, 185],
  [-270, null, 160, 175],
  [-240, 176, 129, 165],
  [-210, 160, null, null],
  [-180, 129, 130, 150],
  [-120, 130, 110, 140],
  [-60, 110, 84, 113],
  [0, 84, 80, 92],
  [60, 80, 73, 83],
  [120, 73, 72, 76],
  [150, null, 60, null],
  [180, 72, 50, 70],
  [210, 60, null, null],
  [240, 50, 35, 55],
  [300, 35, 308, 45],
  [360, 20, 306, 33],
  [420, 10, 307, 15],
  [480, 4, 3, 11],
  [540, 3, 7, 9],
  [570, null, null, 8],
  [600, 7, null, 2],
  [660, null, null, 6],
  [720, null, null, 0],
];

// Posted text of a new zone, then the stored instant. The dates are ones whose offsets no later rule change moves.
const NEW_ZONES = [
  ['timeZoneCode=306', '2026-01-15T10:00', '2026-01-15T17:00'],
  ['timeZoneCode=306', '2026-07-15T12:00', '2026-07-15T18:00'],
  ['timezoneoffset=360; isDSTSupport=true; isDSTObserved=true', '2026-07-15T12:00', '2026-07-15T18:00'],
  ['timezoneoffset=-825; isDSTSupport=true; isDSTObserved=true', '2026-01-15T10:00', '2026-01-14T20:15'],
  ['timezoneoffset=-825; isDSTSupport=true; isDSTObserved=true', '2026-07-15T12:00', '2026-07-14T23:15'],
  ['timezoneoffset=570; isDSTSupport=false; isDSTObserved=false', '2026-07-15T12:00', '2026-07-15T21:30'],
];
// @test-kind contract: every code that the server can set names a zone here, so no date of such a visitor is refused
test('every code of the recorded offsets names a time zone', () => {
  for (const code of OFFSET_CODES.flatMap(([, ...codes]) => codes).filter((value) => value !== null))
    assert.equal(typeof visitorZone(`timeZoneCode=${code}`), 'function', String(code));
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: which code an offset gets; the instant each code stores is worked out here from the zone's published rules, as recorded for other codes on 2026-12-23
test('a user-local column reads a posted time in a zone of the added offsets', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: [WHEN] });
  for (const [cookie, posted, expected] of NEW_ZONES) {
    await submitOrder(app, 'entityform', { x_depotcode: 'N-7', x_when: `${posted}:00.0000000` }, cookie);
    assert.equal(instant(orders().at(-1).x_when), `${expected}:00.000Z`, `${posted} ${cookie}`);
  }
  assert.equal(orders().length, NEW_ZONES.length);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs of every quarter-hour offset from -840 to 720 with each pair of summer time flags: the server answers timezoneoffset, isDSTSupport and isDSTObserved with the cookie timeZoneCode, once
test('a page answers the zone cookies of the browser with timeZoneCode and never replaces one', async (t) => {
  const { app } = await requiredColumnsSite(t);
  const given = async (cookie) => {
    const response = await fetch(app.url + '/', { headers: { cookie } });
    return response.headers.getSetCookie().filter((value) => value.startsWith('timeZoneCode='));
  };
  const cookies = (offset, support, observed) =>
    `timezoneoffset=${offset}; isDSTSupport=${support}; isDSTObserved=${observed}`;
  const code = (value) => (value == null ? [] : [`timeZoneCode=${value}; path=/; secure; HttpOnly; SameSite=Lax`]);
  // Every quarter hour from UTC+14 to UTC-12: an offset that the table does not name gets no cookie.
  const recorded = new Map(OFFSET_CODES.map(([offset, ...codes]) => [offset, codes]));
  assert.equal(recorded.size, 41);
  for (let offset = -840; offset <= 720; offset += 15) {
    const [winter, summer, none] = recorded.get(offset) ?? [null, null, null];
    assert.deepEqual(await given(cookies(offset, true, false)), code(winter), `${offset} winter`);
    assert.deepEqual(await given(cookies(offset, true, true)), code(summer), `${offset} summer`);
    assert.deepEqual(await given(cookies(offset, false, false)), code(none), `${offset} without summer time`);
  }
  for (const cookie of ['', '; isDSTSupport=true', '; isDSTObserved=false', '; timeZoneCode='])
    assert.deepEqual(await given(`timezoneoffset=-120${cookie}`), code(140), cookie);
  // Other minutes, text and offsets beyond the range get no code here; what the server does with them is not recorded.
  for (const cookie of [
    '',
    'timezoneoffset=',
    'timezoneoffset=soon',
    'timezoneoffset=-7',
    'timezoneoffset=-855',
    'timezoneoffset=735',
    'timezoneoffset=99999',
    'timeZoneCode=9999',
    'timeZoneCode=abc',
    'timeZoneCode=35',
  ])
    assert.deepEqual(await given(cookie && `${cookie}; isDSTSupport=true; isDSTObserved=false`), [], cookie);
  assert.deepEqual(await given('timeZoneCode=9999; ' + cookies(-120, true, false)), []);
});

// @test-kind observation: hosted Power Pages capture (2026-12-23, two equal runs): the page's own script writes the three zone cookies; which month has summer time is worked out here
test("a page's script writes the zone cookies of the browser", () => {
  const written = (now, january, july) => {
    const cookies = [];
    class BrowserDate extends Date {
      constructor(...parts) {
        super(...(parts.length ? parts : [now]));
      }
      getTimezoneOffset() {
        const month = this.getUTCMonth();
        return month > 2 && month < 10 ? july : january;
      }
    }
    const document = {
      set cookie(value) {
        cookies.push(value);
      },
    };
    try {
      vm.runInNewContext(clientRuntime('token', 1), { window: {}, document, Date: BrowserDate });
    } catch {
      // The rest of the runtime needs a page.
    }
    return cookies;
  };
  const cookies = (offset, support, observed) =>
    [`timezoneoffset=${offset}`, `isDSTSupport=${support}`, `isDSTObserved=${observed}`].map(
      (text) => `${text}; path=/`,
    );
  assert.deepEqual(written('2026-12-23T12:00:00Z', -120, -180), cookies(-120, true, false));
  assert.deepEqual(written('2026-07-15T12:00:00Z', -120, -180), cookies(-180, true, true));
  assert.deepEqual(written('2026-12-23T12:00:00Z', -660, -600), cookies(-660, true, true));
  assert.deepEqual(written('2026-07-15T12:00:00Z', -330, -330), cookies(-330, false, false));
});

// @test-kind unproven: these texts were recorded on basic forms only; a multistep form shares their server-side validation
test('a step of a multistep form reads posted dates as a basic form does', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: [DAY, FIXED] });
  for (const [posted, day, fixed] of RECORDED) {
    assert.equal(
      (await submitOrder(app, 'webform', { x_depotcode: 'N-7', x_day: posted, x_fixed: posted })).status,
      302,
      posted,
    );
    const row = orders().at(-1);
    assert.deepEqual([row.x_day, instant(row.x_fixed)], [day, fixed], posted);
  }
  const refused = await submitOrder(app, 'webform', { x_depotcode: 'N-7', x_day: '2026-12-22' });
  assert.equal(refused.status, 200);
  assert.ok(refused.html.includes(refusal('x_day')));
  assert.equal(orders().length, RECORDED.length);
});

const COLUMNS = [
  { ...DAY, label: 'Day' },
  { ...DAY_LOCAL, label: 'Day local' },
  { ...date('x_moment', 'UserLocal', 'DateAndTime'), label: 'Moment' },
  { ...FIXED, label: 'Fixed' },
];
const AT = '2026-12-22T01:30:00';
const SUFFIXES = ['', 'Z', '+02:00'];
const withDecimals = (count) => SUFFIXES.map((suffix) => `${AT}${count ? '.' : ''}${'0'.repeat(count)}${suffix}`);
const REFUSED_ON_BOTH = [...[0, 1, 2, 3, 4, 5, 6, 8].flatMap(withDecimals), '2026-12-22'];
// Recorded on the basic form only.
const REFUSED_ON_BASIC = [...withDecimals(9), `${AT}.1Z`, `${AT}.123456Z`, `${AT}.12345678Z`];
// Posted text with seven decimals, then the four stored values in column order.
const SEVEN = [
  [`${AT}.0000000`, '2026-12-22', '2026-12-21T23:30', '2026-12-21T23:30', '2026-12-22T01:30'],
  [`${AT}.0000000Z`, '2026-12-22', '2026-12-22T01:30', '2026-12-22T01:30', '2026-12-22T01:30'],
  [`${AT}.0000000+02:00`, '2026-12-21', '2026-12-21T21:30', '2026-12-21T21:30', '2026-12-21T23:30'],
];
const FORMS = [
  ['entityform', 200, [...REFUSED_ON_BOTH, ...REFUSED_ON_BASIC]],
  ['webform', 302, REFUSED_ON_BOTH],
];
const inColumns = (posted) => Object.fromEntries(COLUMNS.map(({ name }) => [name, posted]));
const summaryLines = (html) =>
  [...(/class="validation-header">.*?<ul>(.*?)<\/ul>/s.exec(html)?.[1] ?? '').matchAll(/<a [^>]*>([^<]*)<\/a>/g)].map(
    ([, line]) => line.trim(),
  );

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: a basic and a multistep form that insert four optional date columns, posted with the zone cookie of UTC+2
test('basic and multistep forms refuse other numbers of decimals with one line per column and keep the text', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: COLUMNS });
  for (const [kind, , refused] of FORMS)
    for (const posted of refused) {
      const { status, html } = await submitOrder(app, kind, { x_depotcode: 'N-7', ...inColumns(posted) }, ZONE);
      assert.equal(status, 200, `${kind} ${posted}`);
      assert.deepEqual(
        summaryLines(html),
        COLUMNS.map(({ label }) => refusal(label)),
        `${kind} ${posted}`,
      );
      for (const { name } of COLUMNS) assert.equal(shown(html, name), posted, `${kind} ${name}`);
    }
  assert.deepEqual(orders(), []);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: the four stored values of each text with seven decimals are the same from a basic and a multistep form
test('basic and multistep forms store the same four values of a time with seven decimals', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: COLUMNS });
  for (const [kind, saved] of FORMS)
    for (const [posted, day, ...times] of SEVEN) {
      const answer = await submitOrder(app, kind, { x_depotcode: 'N-7', ...inColumns(posted) }, ZONE);
      assert.equal(answer.status, saved, `${kind} ${posted}`);
      const row = orders().at(-1);
      assert.deepEqual(
        [row.x_day, ...[row.x_daylocal, row.x_moment, row.x_fixed].map(instant)],
        [day, ...times.map((time) => `${time}:00.000Z`)],
        `${kind} ${posted}`,
      );
    }
  assert.equal(orders().length, FORMS.length * SEVEN.length);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: a basic form saves seven decimals that are not zero; the stored values were not read
test('a basic form saves a time whose seven decimals are not zero', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: COLUMNS });
  const values = { x_depotcode: 'N-7', ...inColumns(`${AT}.1234567Z`) };
  const { status, html } = await submitOrder(app, 'entityform', values, ZONE);
  assert.equal(status, 200);
  assert.match(html, /Order received/);
  assert.equal(orders().length, 1);
});

const LOADED = '2026-01-05T06:00:00Z';
async function editSite(t) {
  const columns = [DAY, FIXED, WHEN, DAY_LOCAL];
  const site = await ticketSite(t, {
    liquid: '{% entityform name: "edit" %}',
    files: { 'edit.basicform.yml': basicForm('edit', 'edit', 'adx_hideformonsuccess: false') },
    schemas: { edit: { entity: 'x_ticket', mode: 100000001, fields: [{ name: 'x_name', type: 'text' }, ...columns] } },
    mutate: ({ mappings, tables }) => {
      for (const { name, dataverseType, dateTimeBehavior, format } of columns)
        mappings.x_ticket.fields[name] = { dataverseType, dateTimeBehavior, format };
      const row = tables.x_ticket.find((ticket) => ticket.x_ticketid === rowId('d', 1));
      Object.assign(row, { x_name: 'Dates', x_day: '2026-01-05', x_fixed: LOADED, x_when: LOADED, x_daylocal: LOADED });
    },
  });
  site.headers.cookie += `; ${ZONE}`;
  const route = `/?id=${rowId('d', 1)}`;
  return {
    page: () => site.page(route),
    post: (values) => site.submit('edit', 'UpdateButton', { x_name: 'Dates', ...values }, { route }),
    boxes: (html) => columns.map(({ name }) => shown(html, name)),
    stored: () => {
      const { x_day, x_fixed, x_when, x_daylocal } = site.ticket('Dates');
      return [x_day, ...[x_fixed, x_when, x_daylocal].map(instant)];
    },
  };
}
const inEvery = (posted) => ({ x_day: posted, x_fixed: posted, x_when: posted, x_daylocal: posted });
/** The texts of a loaded form: only a user-local time carries a Z. */
const loadedText = ([day, fixed, when, dayLocal]) => [
  `${day}T00:00:00.0000000`,
  fixed.replace('.000Z', '.0000000'),
  when.replace('.000Z', '.0000000Z'),
  dayLocal.replace('.000Z', '.0000000Z'),
];

test('an edit form shows each kind of date column in its own text and markup', async (t) => {
  const { page, boxes } = await editSite(t);
  const html = await page();
  assert.deepEqual(boxes(html), [
    '2026-01-05T00:00:00.0000000',
    '2026-01-05T06:00:00.0000000',
    '2026-01-05T06:00:00.0000000Z',
    '2026-01-05T06:00:00.0000000Z',
  ]);
  for (const [name, type, behavior] of [
    ['x_day', 'date', 'DateOnly'],
    ['x_fixed', 'datetime', 'TimeZoneIndependent'],
    ['x_when', 'datetime', 'UserLocal'],
    ['x_daylocal', 'date', 'UserLocal'],
  ])
    assert.match(
      html,
      new RegExp(
        `<input name="[^"]*\\$${name}" type="text" value="[^"]*" id="${name}" class="datetime form-control " data-ui="datetimepicker" data-type="${type}" data-attribute="${name}" data-behavior="${behavior}">`,
      ),
    );
});

test('an edit form saves posted dates as an insert form does, keeps their text and shows the saved date in a new page', async (t) => {
  const { page, post, boxes, stored } = await editSite(t);
  for (const [posted, day, fixed, local] of RECORDED) {
    const { status, html } = await post(inEvery(posted));
    assert.equal(status, 200);
    assert.deepEqual(stored(), [day, fixed, local, local], posted);
    assert.deepEqual(boxes(html), Array(4).fill(posted));
    assert.deepEqual(boxes(await page()), loadedText(stored()), posted);
  }
});

test('an edit form leaves the row unchanged for a refused date and for dates posted back as loaded', async (t) => {
  const { page, post, boxes, stored } = await editSite(t);
  const before = stored();
  const loaded = boxes(await page());
  for (const posted of REFUSED) {
    const { status, html } = await post(inEvery(posted));
    assert.equal(status, 200);
    assert.ok(html.includes(refusal('x_day')), posted);
    assert.deepEqual(boxes(html), Array(4).fill(posted));
    assert.deepEqual(stored(), before, posted);
  }
  const [x_day, x_fixed, x_when, x_daylocal] = loaded;
  const { html } = await post({ x_day, x_fixed, x_when, x_daylocal });
  assert.deepEqual([boxes(html), stored()], [loaded, before]);
});
