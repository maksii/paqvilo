// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, by a signed-in contact who may read every row and delete only some: a modern list offers Delete on every row, sends at once without a confirmation, and shows its message bars; a refused row stays, a deleted one is gone after the list has asked its data again
import assert from 'node:assert/strict';
import test from 'node:test';
import { signInContext } from '../testing/session.mjs';
import { CONTACT, rowId, ticketSite } from '../test/support/ticket-forms-site.mjs';
import { sharedBrowser } from './shared-browser.mjs';

const shared = sharedBrowser({ headless: true });
const LIST = [
  `adx_entitylistid: ${rowId('e', 1)}`,
  'adx_name: Tickets',
  'adx_entityname: x_ticket',
  'adx_pagesize: 10',
  `adx_settings: '{"ItemActions":[{"Type":"CrmEntityFormView-DeleteAction"}]}'`,
].join('\n');
const [OWN, FOREIGN] = [1, 2].map((number) => rowId('d', number));

/** The page of a modern list of two tickets that may be read; the contact may delete only the first. */
async function openList(t) {
  const { app, rows } = await ticketSite(t, {
    liquid: "{% include 'entity_list' key: 'Tickets' isModern: 'true' %}",
    files: { 'Tickets.list.yml': LIST },
    mutate(state) {
      state.mappings.x_ticket.fields.x_contactref = { dataverseType: 'lookup', targets: ['contact'] };
      state.tables.x_ticket[0].x_contactref = { id: CONTACT, logical_name: 'contact' };
      const rule = { entity: 'x_ticket', roles: ['Member'] };
      state.permissions = [
        { ...rule, id: 'read', scope: 'global', operations: ['read'] },
        { ...rule, id: 'own', scope: 'contact', field: 'x_contactref', operations: ['read', 'delete'] },
      ];
    },
  });
  const page = await shared.page(t);
  await signInContext(page.context(), app, CONTACT, { roles: ['Member'] });
  const dialogs = [];
  const data = [];
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.type());
    void dialog.accept();
  });
  page.on('request', (request) => {
    if (request.url().includes('/_services/entity-grid-data.json/')) data.push(request.url());
  });
  await page.goto(`${app.url}/`);
  const list = page.locator('[data-pp-modern-list]');
  await list.locator('tbody tr').nth(1).waitFor();
  /** Chooses Delete of a row and holds the request until `waiting` has run. */
  const choose = async (id, waiting) => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    await page.route('**/_services/entity-grid-delete/**', async (route) => {
      await gate;
      await route.fallback();
    });
    const sent = page.waitForRequest((request) => request.url().includes('/_services/entity-grid-delete/'));
    await list.locator(`tr[data-id="${id}"] [data-action-type="4"]`).click();
    const request = await sent;
    await waiting();
    release();
    const response = await request.response();
    return { request, status: response.status() };
  };
  return { list, choose, dialogs, data, ids: () => rows('x_ticket').map((row) => row.x_ticketid) };
}

const bar = (list) =>
  list
    .locator('.ms-MessageBar')
    .evaluateAll((bars) =>
      bars.map((element) => [element.className, element.getAttribute('role'), element.textContent]),
    );
const WAITING = ['ms-MessageBar ms-MessageBar-singleline', 'region', 'Deleting record ...'];

test('every row offers Delete, and a refused one stays with the message of the list', async (t) => {
  const { list, choose, dialogs, data, ids } = await openList(t);
  assert.deepEqual(
    await list
      .locator('tbody tr')
      .evaluateAll((rows) => rows.map((row) => row.querySelector('[data-action-type="4"]')?.disabled)),
    [false, false],
  );
  const asked = data.length;
  const { request, status } = await choose(FOREIGN, async () => assert.deepEqual(await bar(list), [WAITING]));
  assert.equal(status, 403);
  assert.equal(request.postData(), `{"EntityReference":{"Id":"${FOREIGN}","LogicalName":"x_ticket"}}`);
  const { 'content-type': type, 'x-requested-with': script } = await request.allHeaders();
  assert.match(type, /^application\/json/);
  assert.equal(script, 'XMLHttpRequest');
  const message = list.locator('div.ms-MessageBar--error > div.ms-MessageBar-text');
  await message.waitFor();
  assert.deepEqual(await bar(list), [['ms-MessageBar ms-MessageBar--error', 'region', 'Record deletion failed']]);
  assert.deepEqual(
    [await message.getAttribute('role'), await message.getAttribute('aria-live')],
    ['alert', 'assertive'],
  );
  assert.equal(await list.locator('.view-error').isVisible(), false);
  assert.equal(await list.locator('tbody tr').count(), 2);
  assert.deepEqual([ids(), data.length, dialogs], [[OWN, FOREIGN], asked, []]);
});

test('an allowed Delete asks for the data again and shows its success', async (t) => {
  const { list, choose, dialogs, data, ids } = await openList(t);
  const asked = data.length;
  const { status } = await choose(OWN, async () => assert.deepEqual(await bar(list), [WAITING]));
  assert.equal(status, 204);
  await list.locator('div.ms-MessageBar--success').waitFor();
  await list.locator(`tr[data-id="${FOREIGN}"]:first-child:last-child`).waitFor();
  assert.deepEqual(await bar(list), [
    ['ms-MessageBar ms-MessageBar--success', 'region', 'Record deleted successfully'],
  ]);
  assert.deepEqual([ids(), data.length, dialogs], [[FOREIGN], asked + 1, []]);
});
