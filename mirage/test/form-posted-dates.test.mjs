// @test-kind observation: hosted Power Pages captures (2026-12-22 and 2026-12-23, two equal runs each, basic forms that insert and edit, a server two hours east of UTC in winter): only a round-trip time with seven decimals is taken, and the answer to a post keeps the posted text; restated on invented tables
import test from 'node:test';
import assert from 'node:assert/strict';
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
// A zone with the offset of the recording: two hours in December, three in July.
const observed = { portalQueryTimeZone: 'Europe/Kiev', evidence: 'Recorded two hours east of UTC in December.' };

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
  const { app, orders } = await requiredColumnsSite(t, { fields: [DAY, FIXED, WHEN, DAY_LOCAL], observed });
  for (const [posted, day, fixed, local] of RECORDED) {
    const { status, html } = await submitOrder(app, 'entityform', {
      x_depotcode: 'N-7',
      x_day: posted,
      x_fixed: posted,
      x_when: posted,
      x_daylocal: posted,
    });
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
  const { app, orders } = await requiredColumnsSite(t, { fields: columns, observed });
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

// @test-kind unproven: recorded in one run only: a user-local column loses three hours in July and two in December
test('a user-local column follows the summer time of the posted date, not of today', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: [WHEN], observed });
  for (const [posted, saved] of [
    ['2026-07-22T10:00:00.0000000', '2026-07-22T07:00:00.000Z'],
    ['2026-07-22T10:00:00.0000000+02:00', '2026-07-22T05:00:00.000Z'],
    ['2026-07-22T10:00:00.0000000Z', '2026-07-22T10:00:00.000Z'],
    ['2026-12-22T10:00:00.0000000', '2026-12-22T08:00:00.000Z'],
  ]) {
    await submitOrder(app, 'entityform', { x_depotcode: 'N-7', x_when: posted });
    assert.equal(instant(orders().at(-1).x_when), saved, posted);
  }
});

// @test-kind unproven: the source of the hosted zone is not recorded; without portalQueryTimeZone the local model reads the time in settings.timeZoneOffsetMinutes, UTC by default
test('a user-local column reads a time without a zone as UTC when the site names no zone', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: [WHEN] });
  await submitOrder(app, 'entityform', { x_depotcode: 'N-7', x_when: '2026-12-22T10:00:00.0000000' });
  assert.equal(instant(orders()[0].x_when), '2026-12-22T10:00:00.000Z');
});

// @test-kind unproven: only basic forms were recorded; a multistep form shares its server-side validation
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
    options: { observed },
  });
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
