// @test-kind contract: the /_sim/ workspace keeps what a person enters, on a real portal runtime with invented data
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { sharedAdminBrowser, workspaceSettled } from './shared-browser.mjs';

const openPage = sharedAdminBrowser();
const FILES = {
  'website.yml': 'adx_websiteid: site\nadx_name: Contoso workspace',
  'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /',
  'webrole.yml':
    '- adx_webroleid: readers\n  adx_name: Readers\n- adx_webroleid: external\n  adx_name: "Readers, external"\n- adx_webroleid: members\n  adx_name: Members',
  'sitesetting.yml': '- adx_sitesettingid: s1\n  adx_name: Feature/Banner\n  adx_value: on',
};

async function workspace(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'admin-editors-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(FILES)) await fs.writeFile(path.join(directory, name), text);
  const app = await createSimulator({
    sourceDir: directory,
    initial: {
      version: 1,
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid' },
        x_item: {
          entitySet: 'x_items',
          idColumn: 'x_itemid',
          fields: { x_big: { type: 'bigint' }, x_exact: { type: 'decimal' }, x_name: { type: 'string' } },
        },
      },
      tables: {
        contact: [{ contactid: 'alex', fullname: 'Alex Contoso' }],
        x_item: [{ x_itemid: 'first', x_name: 'First' }],
      },
      permissions: [],
      plugins: [{ id: 'rule', entity: 'contact', operations: ['create'], validate: [{ field: 'x', required: true }] }],
      presets: {},
      settings: {},
      simulator: { mode: 'local', pageMode: 'local', identity: { roles: [] }, live: {}, endpoints: [] },
    },
    port: 0,
    watch: false,
  });
  ownedFixture(t).add(() => app.close());
  const page = await openPage(t, app.adminUrl);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const show = async (view) => {
    await page.goto('about:blank');
    await page.goto(`${app.adminUrl.split('#')[0]}#${view}`);
    await workspaceSettled(page);
  };
  const api = async (method, route, body) => {
    const headers = { 'x-sim-csrf': app.csrf, 'content-type': 'application/json' };
    const response = await page.request.fetch(new URL(`/_sim/api${route}`, app.adminUrl).href, {
      method,
      headers,
      ...(body ? { data: body } : {}),
    });
    return { status: response.status(), text: await response.text() };
  };
  const read = async (route) => JSON.parse((await api('GET', route)).text);
  return { app, page, show, api, read };
}

const editor = (page) => page.locator('#editor-json');
/** Saves the open editor and answers the refusal it shows, or '' when it closed. */
async function save(page, text) {
  await editor(page).fill(text);
  await page.locator('#editor-form button[type=submit]').click();
  await page.waitForFunction(
    () => !document.querySelector('#editor').open || !document.querySelector('#editor-error').hidden,
  );
  return (await page.locator('#editor').isVisible()) ? page.locator('#editor-error').textContent() : '';
}

test('the record editor shows and keeps every digit of a number', async (t) => {
  const { page, show, api } = await workspace(t);
  const exact = '"x_big":9007199254740993,"x_exact":12345678901234.1234567891';
  assert.equal((await api('PATCH', '/records/x_item/first', `{${exact}}`)).status, 200);
  const open = async () => {
    await show('records?entity=x_item');
    await page.locator('[data-edit="records"][data-id="first"]').click();
    return editor(page).inputValue();
  };
  let text = await open();
  assert.match(text, /"x_big": 9007199254740993,/);
  assert.match(text, /"x_exact": 12345678901234\.1234567891/);
  assert.equal(await save(page, text.replace('"First"', '"Second"')), '');
  let stored = (await api('GET', '/records/x_item/first')).text;
  assert.ok(stored.includes('"x_name":"Second"') && stored.includes(exact), stored);
  text = await open();
  assert.equal(await save(page, text.replace('9007199254740993', '9007199254740995')), '');
  stored = (await api('GET', '/records/x_item/first')).text;
  assert.ok(stored.includes('"x_big":9007199254740995,"x_exact":12345678901234.1234567891'), stored);
  assert.match(await page.locator('#content').innerText(), /9007199254740995/);
});

test('a persona catalogue entry keeps every digit when another entry or field is saved', async (t) => {
  const { page, show, api } = await workspace(t);
  const exact = '{"contoso:limits":{"amount":12345678901234.1234567891,"count":9007199254740993}}';
  const digest = JSON.parse((await api('GET', '/personas')).text).catalogDigest;
  const catalog = `{"version":1,"groups":[{"id":"team","label":"Team"}],"personas":[{"key":"alex","contactId":"11111111-1111-4111-8111-111111111111","label":"Alex","group":"team","extensions":${exact}}]}`;
  const put = await api('PUT', '/persona-catalog', `{"catalog":${catalog},"expectedDigest":"${digest}"}`);
  assert.equal(put.status, 200, put.text);
  await show('access');
  await page.locator('[data-persona-management]').evaluate((node) => (node.open = true));
  const rename = async (kind, id, label) => {
    await page.locator('[data-persona-management] [data-kind]').selectOption(kind);
    await page.locator(`[data-edit-entry="${id}"]`).click();
    const form = page.locator('#persona-metadata-editor');
    if (kind === 'personas')
      assert.match(await form.locator('[name="extensions"]').inputValue(), /"count": 9007199254740993/);
    await form.locator('[name="label"]').fill(label);
    await form.locator('button[type=submit]').click();
    await form.waitFor({ state: 'detached' });
    const { text } = await api('GET', '/personas');
    assert.ok(text.includes(`"label":"${label}"`) && text.includes(exact), text);
  };
  await rename('groups', 'team', 'Renamed team');
  await rename('personas', 'alex', 'Alex Renamed');
});

test('a definition loses what was deleted in the editor and cannot be renamed there', async (t) => {
  const { page, show, read } = await workspace(t);
  await show('plugins');
  const edit = page.locator('[data-edit="plugins"][data-id="rule"]').first();
  await edit.click();
  const opened = await editor(page).inputValue();
  assert.match(await save(page, opened.replace('"rule"', '"other"')), /Keep the id unchanged/);
  assert.deepEqual(
    (await read('/plugins')).map((rule) => rule.id),
    ['rule'],
  );
  const kept = JSON.parse(opened);
  delete kept.validate;
  assert.equal(await save(page, JSON.stringify(kept)), '');
  assert.equal((await read('/plugins'))[0].validate, undefined);

  await show('overrides');
  await page.locator('[data-edit="portal-settings"][data-id="Feature/Banner"]').first().click();
  assert.match(await save(page, '{"name":"Feature/Renamed","value":"off"}'), /To rename it, add a new one/);
  assert.equal(await save(page, '{"name":"Feature/Banner","value":"off"}'), '');
  assert.deepEqual(
    (await read('/portal-settings')).map(({ name, value }) => [name, value]),
    [['Feature/Banner', 'off']],
  );
});

test('a link to another table starts without the sort of the table before', async (t) => {
  const { page, show } = await workspace(t);
  await show('records?entity=x_item');
  await page.locator('[data-table-sort="records"][data-sort-key="x_name"]').click();
  await page.locator('th[aria-sort="ascending"]').waitFor();
  const follow = async (hash) => {
    await page.evaluate((hash) => (location.hash = hash), hash);
    await page.locator('#record-results, #content').getByText('Alex Contoso').first().waitFor();
    await workspaceSettled(page);
    assert.equal(await page.locator('th[aria-sort="ascending"]').count(), 0);
  };
  await follow('#records?entity=contact');
  await follow('#records?entity=contact&id=alex');
});

test('the table is shown unsorted when the runtime no longer has the sorted column', async (t) => {
  const { page, show } = await workspace(t);
  await show('records?entity=x_item');
  const asked = [];
  await page.route('**/api/records/x_item?*', async (route) => {
    const sort = new URL(route.request().url()).searchParams.get('sort');
    asked.push(sort);
    if (!sort) return route.continue();
    const error = { code: 'InvalidQueryParameter', message: 'No column x_name.', parameter: 'sort' };
    await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error }) });
  });
  await page.locator('[data-table-sort="records"][data-sort-key="x_name"]').click();
  await page.locator('[data-edit="records"][data-id="first"]').waitFor();
  await workspaceSettled(page);
  assert.deepEqual(asked, ['x_name', null]);
  assert.equal(await page.locator('th[aria-sort="ascending"]').count(), 0);
});

test('a web role whose name contains a comma stays one role', async (t) => {
  const { app, page, show, api, read } = await workspace(t);
  await show('access?panel=manual-identity');
  const form = page.locator('#identity-form');
  const openForm = () =>
    form.evaluate((node) => {
      for (let item = node; item; item = item.parentElement) if (item.matches('details')) item.open = true;
    });
  await openForm();
  const box = (role) => page.locator(`[data-role-choice="${role}"]`);
  await box('Readers, external').check();
  await box('Members').check();
  assert.equal(await page.locator('#identity-roles').inputValue(), '"Readers, external", Members');
  await form.locator('button[type=submit]').click();
  await page.locator('#notification').getByText('Configuration saved.').waitFor();
  assert.deepEqual(app.store.state.simulator.identity.roles, ['Readers, external', 'Members']);
  await show('access?panel=manual-identity');
  await openForm();
  assert.equal(await box('Readers, external').isChecked(), true);
  assert.equal(await box('Readers').isChecked(), false);
  // Typed without quotes, the known name is still one role, and the boxes follow.
  await page.locator('#identity-roles').fill('Readers, external, Readers');
  assert.deepEqual(
    [await box('Readers').isChecked(), await box('Readers, external').isChecked(), await box('Members').isChecked()],
    [true, true, false],
  );

  // The simulation override of a signed-in browser reads and shows its roles in the same way.
  const { status, text } = await api('POST', '/session/sign-in', { contactId: 'alex' });
  assert.equal(status, 200, text);
  await show('access?panel=session-override');
  await page.locator('#override-roles').fill('Readers, external, Members');
  await page.locator('#session-override-form button[type=submit]').click();
  await page.locator('[data-action="session-override-clear"]').waitFor({ state: 'attached' });
  await workspaceSettled(page);
  await show('access?panel=session-override');
  assert.equal(await page.locator('#override-roles').inputValue(), '"Readers, external", Members');
  assert.deepEqual((await read('/session')).roles, ['Readers, external', 'Members']);
});

test('a scenario gets a free ID from any name', async (t) => {
  const { app, page, show } = await workspace(t);
  await show('scenarios?panel=scenario-save');
  const saved = async (name, id = '') => {
    await page.locator('#scenario-form').evaluate((node) => {
      for (let item = node; item; item = item.parentElement) if (item.matches('details')) item.open = true;
    });
    await page.locator('#scenario-name').fill(name);
    await page.locator('#scenario-id').fill(id);
    await page.locator('#scenario-permission-mode').selectOption('enforce');
    const answer = page.waitForResponse((response) => response.request().method() === 'POST');
    await page.locator('#scenario-form button[type=submit]').click();
    const status = (await answer).status();
    await workspaceSettled(page);
    return status;
  };
  assert.equal(await saved('Перевірка доступу'), 201);
  assert.equal(await saved('...'), 201);
  assert.equal(await saved('Review access'), 201);
  assert.equal(await saved('Review access!'), 201);
  assert.equal(await saved('Another', 'review-access'), 409, 'an ID the person typed is never changed');
  assert.deepEqual(
    Object.values(app.store.state.simulator.scenarios).map(({ id, name }) => [id, name]),
    [
      ['scenario-1', 'Перевірка доступу'],
      ['scenario-2', '...'],
      ['review-access', 'Review access'],
      ['review-access-2', 'Review access!'],
    ],
  );
});
