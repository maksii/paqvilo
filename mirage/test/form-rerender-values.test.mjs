// @test-kind contract: what a portal form keeps and offers when a postback or a step renders it again (docs/forms-lists-parity.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { nativeFormControlIds } from '../lib/native-postback.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const customer = { customerid: ACCOUNT, customerid_name: 'Contoso & Co', customerid_entityname: 'account' };
const fields = [
  { name: 'title', type: 'text', label: 'Title', required: true },
  { name: 'note', type: 'text', label: 'Note' },
  {
    name: 'kind',
    dataverseType: 'picklist',
    label: 'Kind',
    defaultValue: 1,
    options: [
      { value: 1, label: 'One' },
      { value: 2, label: 'Two' },
    ],
  },
  { name: 'flag', dataverseType: 'bit', label: 'Flag', controlStyle: 100000000, defaultValue: true },
  { name: 'customerid', type: 'lookup', label: 'Customer' },
];
const tab = (name, ...names) => ({
  name,
  label: name,
  showLabel: true,
  columns: [{ width: '100%', sections: [{ name, label: name, rows: names.map((field) => [{ name: field }]) }] }],
});
const step = (stepId, extra) => ({
  stepId,
  entity: 'sample',
  mode: 100000001,
  fields: [{ name: 'title', type: 'text', label: 'Title' }],
  metadata: {},
  ...extra,
});

async function portal(t) {
  const app = await createSimulator({
    sourceDir: path.join(import.meta.dirname, 'fixtures/form-findings-portal'),
    watch: false,
    initial: {
      mappings: {
        sample: {
          entitySet: 'samples',
          idColumn: 'sampleid',
          nameColumn: 'title',
          fields: {
            title: { dataverseType: 'nvarchar' },
            note: { dataverseType: 'nvarchar' },
            kind: { dataverseType: 'picklist' },
            flag: { dataverseType: 'bit' },
          },
          relationships: {
            customer_account: { entity: 'account', from: 'customerid', to: 'accountid', many: false },
            customer_contact: { entity: 'contact', from: 'customerid', to: 'contactid', many: false },
          },
        },
        account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' },
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
      },
      tables: {
        sample: [],
        account: [{ accountid: ACCOUNT, name: 'Contoso & Co' }],
        contact: [{ contactid: 'alex', fullname: 'Alex', statecode: 0 }],
      },
      settings: { permissionMode: 'permissive' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identity: { roles: [] },
        live: {},
        endpoints: [],
        componentSchemas: {
          new: { entity: 'sample', fields },
          stepped: {
            entity: 'sample',
            fields,
            layout: [tab('first', 'title', 'kind', 'flag', 'customerid'), tab('second', 'note')],
          },
          wizard: {
            initialStepId: 'create',
            steps: [
              step('create', { mode: 100000000, nextStepId: 'check' }),
              {
                stepId: 'check',
                type: 'condition',
                condition: 'title = Yes',
                nextStepId: 'yes',
                conditionDefaultNextStepId: 'no',
              },
              step('yes'),
              step('no', { nextStepId: 'last' }),
              step('last'),
            ],
          },
        },
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  const headers = signInHeaders(app, 'alex');
  const get = async (route) => (await fetch(app.url + route, { headers })).text();
  const post = async (route, kind, form, target, values, extra = []) => {
    const ids = nativeFormControlIds(kind, form);
    const response = await fetch(app.url + route, {
      method: 'POST',
      redirect: 'manual',
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams([
        ['__RequestVerificationToken', app.csrf],
        ['__EVENTTARGET', /^(?:Next|Previous)Button$/.test(target) && form === 'stepped' ? '' : ids.buttons + target],
        ...Object.entries(values).map(([name, value]) => [ids.names + name, value]),
        ...(form === 'stepped' ? [[ids.names + target, 'x']] : []),
        ...extra,
      ]),
    });
    return { status: response.status, location: response.headers.get('location'), html: await response.text() };
  };
  return { app, get, post };
}
const tagOf = (html, id) => new RegExp(String.raw`<[^>]*\sid="${id}"[^>]*>`).exec(html)?.[0] ?? '';
const valueOf = (html, id) => /\svalue="([^"]*)"/.exec(tagOf(html, id))?.[1].replaceAll('&amp;', '&') ?? '';
const chosen = (html, id) =>
  new RegExp(String.raw`<select[^>]*\sid="${id}".*?</select>`, 's')
    .exec(html)[0]
    .match(/<option selected="selected"[^>]*value="(\d*)"/)?.[1];
const viewStateOf = (html) => ['__VIEWSTATE', /id="__VIEWSTATE" value="([^"]*)"/.exec(html)[1]];
const savedRows = (app) =>
  app.store.snapshot().tables.sample.map(({ title, kind, flag, customerid }) => ({ title, kind, flag, customerid }));

test('an insert form refused by validation shows the posted values, not the column defaults', async (t) => {
  const { post } = await portal(t);
  // The flag's check box is not checked, so the browser leaves it out.
  const refused = await post('/', 'entityform', 'new', 'InsertButton', { title: '', kind: '2' });
  assert.equal(refused.status, 200);
  assert.match(refused.html, /Title is a required field/);
  assert.equal(chosen(refused.html, 'kind'), '2');
  assert.match(tagOf(refused.html, 'flag'), /type="checkbox"/);
  assert.doesNotMatch(tagOf(refused.html, 'flag'), /checked/);
});

test('a polymorphic lookup keeps its name and table when the form renders again, so it saves on the next try', async (t) => {
  const { app, post } = await portal(t);
  const refused = await post('/', 'entityform', 'new', 'InsertButton', { title: '', ...customer });
  const rendered = Object.fromEntries(Object.keys(customer).map((id) => [id, valueOf(refused.html, id)]));
  assert.deepEqual(rendered, customer);
  const saved = await post('/', 'entityform', 'new', 'InsertButton', { title: 'Second try', ...rendered });
  assert.equal(saved.status, 200);
  assert.deepEqual(savedRows(app)[0]?.customerid, { id: ACCOUNT, logical_name: 'account', name: 'Contoso & Co' });
});

test('a posted lookup table the column does not have is neither rendered nor saved', async (t) => {
  const { app, get, post } = await portal(t);
  const forged = { ...customer, customerid_entityname: '"><b>x' };
  const press = (html, target, values) =>
    post('/stepped/', 'entityform', 'stepped', target, values, [viewStateOf(html)]);
  const next = await press(await get('/stepped/'), 'NextButton', { title: 'T', ...forged });
  const back = await press(next.html, 'PreviousButton', {});
  assert.equal(valueOf(back.html, 'customerid'), ACCOUNT);
  assert.equal(valueOf(back.html, 'customerid_entityname'), '');
  assert.equal((await press(next.html, 'InsertButton', { note: 'n' })).status, 400);
  assert.deepEqual(savedRows(app), []);
});

test('auto-generated steps keep a changed choice, an unchecked box and a lookup of an earlier tab', async (t) => {
  const { app, get, post } = await portal(t);
  const press = (html, target, values = {}) =>
    post('/stepped/', 'entityform', 'stepped', target, values, [viewStateOf(html)]);
  const first = await press(await get('/stepped/'), 'NextButton', { title: 'T', kind: '2', ...customer });
  assert.equal(first.status, 200);
  const back = await press(first.html, 'PreviousButton', { note: 'n' });
  assert.equal(chosen(back.html, 'kind'), '2');
  assert.doesNotMatch(tagOf(back.html, 'flag'), /checked/);
  const shown = Object.fromEntries(Object.keys(customer).map((id) => [id, valueOf(back.html, id)]));
  assert.deepEqual(shown, customer);
  const again = await press(back.html, 'NextButton', { title: 'T', kind: chosen(back.html, 'kind'), ...shown });
  const saved = await post('/stepped/', 'entityform', 'stepped', 'InsertButton', { note: 'n' }, [
    viewStateOf(again.html),
  ]);
  assert.equal(saved.status, 200);
  assert.deepEqual(savedRows(app), [
    { title: 'T', kind: 2, flag: false, customerid: { id: ACCOUNT, logical_name: 'account', name: 'Contoso & Co' } },
  ]);
});

test('a very long posted lookup name does not lose the values of the earlier tab', async (t) => {
  const { get, post } = await portal(t);
  const press = (html, target, values) =>
    post('/stepped/', 'entityform', 'stepped', target, values, [viewStateOf(html)]);
  for (const part of ['customerid_name', 'customerid_entityname']) {
    const long = { title: 'T', ...customer, [part]: 'x'.repeat(250_000) };
    const next = await press(await get('/stepped/'), 'NextButton', long);
    const back = await press(next.html, 'PreviousButton', {});
    assert.deepEqual([valueOf(back.html, 'title'), valueOf(back.html, 'customerid')], ['T', ACCOUNT], part);
  }
});

for (const [answer, position, total] of [
  ['Yes', 2, 2],
  ['No', 2, 3],
])
  test(`the step a condition answers ${answer} leads to has its own position and a Previous button`, async (t) => {
    const { get, post } = await portal(t);
    await get('/wizard/');
    const moved = await post('/wizard/', 'webform', 'wizard', 'NextButton', { title: answer });
    assert.equal(moved.status, 302);
    const html = await get(moved.location);
    const indicator = /Step <span class='number'>([0-9]+)<[/]span>Of <span class='number total'>([0-9]+)</.exec(html);
    assert.deepEqual(indicator?.slice(1).map(Number), [position, total]);
    assert.ok(tagOf(html, 'PreviousButton'));
    assert.ok(html.includes('"hasPreviousStep":true'));
    const stepId = new URL(moved.location, 'http://localhost').searchParams.get('stepid');
    assert.equal(stepId, answer.toLowerCase());
    const back = await post(moved.location, 'webform', 'wizard', 'PreviousButton', {});
    assert.match(back.location, /stepid=create/);
  });

test('a page that names a condition step renders the first step, as for an unknown step', async (t) => {
  const { get } = await portal(t);
  for (const stepId of ['check', 'missing']) {
    const html = await get(`/wizard/?stepid=${stepId}`);
    assert.ok(html.includes("Step <span class='number'>1</span>"), stepId);
    assert.match(tagOf(html, 'title'), /type="text"/, stepId);
  }
});
