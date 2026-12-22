// @test-kind observation: hosted Power Pages capture (2026-12-22, recorded twice, enhanced data model, signed-in contact): with the row hidden and the column's client validators removed, the server refuses an empty business-required text column and saves an empty required lookup, on a basic form and on a multistep form; restated on an invented table.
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

// @test-kind contract: a column kind without a capture is refused when its required value is missing, whatever the page did with its validators; the rule is a table by control kind (form-service.mjs).
test('a post without another kind of required column is still refused', async (t) => {
  const kinds = [
    { name: 'x_notes', type: 'textarea', dataverseType: 'memo', label: 'Notes' },
    { name: 'x_mail', type: 'email', label: 'Mail' },
    { name: 'x_count', dataverseType: 'int', label: 'Count' },
    { name: 'x_price', dataverseType: 'money', label: 'Price' },
    { name: 'x_due', dataverseType: 'datetime', type: 'datetime-local', label: 'Due' },
    { name: 'x_size', dataverseType: 'picklist', options: [{ value: 1, label: 'Small' }], label: 'Size' },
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
