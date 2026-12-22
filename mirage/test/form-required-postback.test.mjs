// @test-kind observation: hosted Power Pages capture (2026-12-22, recorded twice, enhanced data model, signed-in contact): with the row hidden and the column's client validators removed, the server refuses an empty business-required text column and saves an empty required lookup, on a basic form and on a multistep form; both forms also refuse an empty required choice, date and whole number; a basic form refuses an empty memo, email, decimal, float, money, choices and drop-down lookup too, saves an empty required file, and saves the preselected No of a yes/no column; restated on an invented table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeFormControlIds } from '../lib/native-postback.mjs';
import { DEPOT, SUMMARY, requiredColumnsSite } from './support/required-columns-site.mjs';

const TEXT_ERROR = 'Depot code is a required field.';

/** The header and the entries of the summary the page shows. */
function summaryOf(html) {
  const summary = /<div[^>]*class="validation-summary[^"]*"[^>]*>[\s\S]*?<\/ul>/.exec(html)?.[0] ?? '';
  return {
    header: summary.includes(SUMMARY),
    entries: [...summary.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(([, entry]) => entry.replace(/<[^>]*>/g, '').trim()),
  };
}

/** Posts one form as its page would after the client validators are gone. */
async function submit(app, kind, values) {
  const basic = kind === 'entityform';
  const ids = nativeFormControlIds(kind, basic ? 'order' : 'steps');
  const response = await fetch(app.url + (basic ? '/' : '/steps/'), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams([
      ['__EVENTTARGET', ids.buttons + (basic ? 'InsertButton' : 'NextButton')],
      ['__EVENTARGUMENT', ''],
      ['__RequestVerificationToken', app.csrf],
      ...Object.entries({ x_code: 'A-1', x_depotcode: '', x_depot: '', ...values }).map(([name, value]) => [
        ids.names + name,
        value,
      ]),
      [ids.names + 'x_depot_entityname', values.x_depot ? 'x_depot' : ''],
    ]),
  });
  return { status: response.status, location: response.headers.get('location'), html: await response.text() };
}

for (const kind of ['entityform', 'webform'])
  for (const [missing, values] of [
    ['both columns', {}],
    ['the text column', { x_depot: DEPOT }],
  ])
    test(`${kind}: a post without ${missing} shows the text message only and saves nothing`, async (t) => {
      const { app, orders } = await requiredColumnsSite(t);
      const { status, html } = await submit(app, kind, values);
      assert.equal(status, 200);
      assert.deepEqual(summaryOf(html), { header: true, entries: [TEXT_ERROR] });
      assert.deepEqual(orders(), []);
    });

test('entityform: a post without the required lookup shows the success message and saves the row', async (t) => {
  const { app, orders } = await requiredColumnsSite(t);
  const { status, html } = await submit(app, 'entityform', { x_depotcode: 'N-7' });
  assert.equal(status, 200);
  assert.match(html, /Order received/);
  assert.deepEqual(summaryOf(html).entries, []);
  assert.deepEqual(
    orders().map((row) => [row.x_code, row.x_depotcode, row.x_depot ?? null]),
    [['A-1', 'N-7', null]],
  );
});

test('webform: a post without the required lookup saves the row and redirects to the next step', async (t) => {
  const { app, orders } = await requiredColumnsSite(t);
  const { status, location } = await submit(app, 'webform', { x_depotcode: 'N-7' });
  assert.equal(status, 302);
  assert.match(location, /\?stepid=second&sessionid=[0-9a-f-]{36}$/);
  assert.deepEqual(
    orders().map((row) => [row.x_code, row.x_depotcode, row.x_depot ?? null]),
    [['A-1', 'N-7', null]],
  );
});

const RECORDED_KINDS = [
  { name: 'x_size', dataverseType: 'picklist', options: [{ value: 1, label: 'Small' }], label: 'Size' },
  { name: 'x_due', dataverseType: 'datetime', type: 'date', dateTimeBehavior: 'DateOnly', label: 'Due' },
  { name: 'x_count', dataverseType: 'int', label: 'Count' },
].map((field) => ({ ...field, required: true }));
const KIND_VALUES = { x_depotcode: 'N-7', x_size: '1', x_due: '2026-12-22T00:00:00.0000000', x_count: '3' };

test('webform: a required choice, date and whole number are refused on a step too', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: RECORDED_KINDS });
  for (const { name, label } of RECORDED_KINDS) {
    const { status, html } = await submit(app, 'webform', { ...KIND_VALUES, [name]: '' });
    assert.equal(status, 200, name);
    assert.deepEqual(summaryOf(html), { header: true, entries: [`${label} is a required field.`] });
  }
  assert.deepEqual(orders(), []);
});

test('a required choice, date and whole number are refused like text, one line per column in form order', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: RECORDED_KINDS });
  const all = await submit(app, 'entityform', { x_size: '', x_due: '', x_count: '' });
  assert.equal(all.status, 200);
  assert.deepEqual(summaryOf(all.html), {
    header: true,
    entries: [TEXT_ERROR, 'Size is a required field.', 'Due is a required field.', 'Count is a required field.'],
  });
  for (const { name, label } of RECORDED_KINDS) {
    const { status, html } = await submit(app, 'entityform', { ...KIND_VALUES, [name]: '' });
    assert.equal(status, 200, name);
    assert.deepEqual(summaryOf(html), { header: true, entries: [`${label} is a required field.`] });
  }
  assert.deepEqual(orders(), []);
  const control = await submit(app, 'entityform', { ...KIND_VALUES, x_depot: DEPOT });
  assert.match(control.html, /Order received/);
  assert.equal(orders().length, 1);
});

test('a date the server cannot read is refused with the unfilled example of the platform message', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: RECORDED_KINDS });
  const { status, html } = await submit(app, 'entityform', { ...KIND_VALUES, x_due: 'not a date' });
  assert.equal(status, 200);
  assert.deepEqual(summaryOf(html).entries, ['Due must have a valid date format. Example: {1}']);
  assert.deepEqual(orders(), []);
});

test('a DateOnly column takes its midnight in UTC and saves the date; the bare date is refused', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, { fields: RECORDED_KINDS });
  const accepted = await submit(app, 'entityform', { ...KIND_VALUES, x_due: '2026-12-22T00:00:00.0000000Z' });
  assert.match(accepted.html, /Order received/);
  const refused = await submit(app, 'entityform', { ...KIND_VALUES, x_due: '2026-12-22' });
  assert.deepEqual(summaryOf(refused.html).entries, ['Due must have a valid date format. Example: {1}']);
  assert.deepEqual(
    orders().map((row) => row.x_due),
    ['2026-12-22'],
  );
});

test('a required yes/no column posts its preselected No and is saved as false', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, {
    fields: [
      {
        name: 'x_urgent',
        dataverseType: 'boolean',
        controlClassId: '67fac785-cd58-4f9f-abb3-4b7ddc6ed5ed',
        label: 'Urgent',
        required: true,
        defaultValue: false,
      },
    ],
  });
  const form = await (await fetch(app.url + '/')).text();
  assert.match(form, /<input id="x_urgent_0" type="radio" [^>]*value="0" checked="checked">/);
  assert.doesNotMatch(form, /<input id="x_urgent_1"[^>]*checked/);
  const { status, html } = await submit(app, 'entityform', { x_depotcode: 'N-7', x_urgent: '0' });
  assert.equal(status, 200);
  assert.match(html, /Order received/);
  assert.deepEqual(
    orders().map((row) => row.x_urgent),
    [false],
  );
});

test('a required file column has no validator and is saved empty', async (t) => {
  const { app, orders } = await requiredColumnsSite(t, {
    fields: [{ name: 'x_scan', type: 'file', dataverseType: 'file', label: 'Scan', required: true }],
  });
  const form = await (await fetch(app.url + '/')).text();
  assert.match(form, /x_scan/);
  assert.match(form, /RequiredFieldValidatorx_depotcode/);
  assert.doesNotMatch(form, /RequiredFieldValidatorx_scan/);
  const { status, html } = await submit(app, 'entityform', { x_depotcode: 'N-7' });
  assert.equal(status, 200);
  assert.match(html, /Order received/);
  assert.deepEqual(
    orders().map((row) => row.x_scan ?? null),
    [null],
  );
});

test('a post without another kind of required column is refused', async (t) => {
  const kinds = [
    { name: 'x_notes', type: 'textarea', dataverseType: 'memo', label: 'Notes' },
    { name: 'x_mail', type: 'email', label: 'Mail' },
    { name: 'x_rate', dataverseType: 'decimal', label: 'Rate' },
    { name: 'x_weight', dataverseType: 'double', label: 'Weight' },
    { name: 'x_price', dataverseType: 'money', label: 'Price' },
    { name: 'x_tags', dataverseType: 'multiselectpicklist', options: [{ value: 1, label: 'Fragile' }], label: 'Tags' },
    { name: 'x_listed', type: 'lookup', lookupStyle: 'dropdown', label: 'Listed depot' },
  ];
  const { app, orders } = await requiredColumnsSite(t, {
    fields: kinds.map((field) => ({ ...field, required: true })),
  });
  const { status, html } = await submit(app, 'entityform', { x_depotcode: 'N-7' });
  assert.equal(status, 200);
  assert.deepEqual(
    summaryOf(html).entries,
    kinds.map((field) => `${field.label} is a required field.`),
  );
  assert.deepEqual(orders(), []);
});
