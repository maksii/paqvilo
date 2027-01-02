// @test-kind compatibility: authored scripts observe the portal grid, jQuery events and WebForms controls through local pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const require = createRequire(import.meta.url);
const SITE = '6a2b3c4d-1e2f-4a5b-8c6d-7e8f9a0b1c2d';
const CONTACT = 'c1000000-0000-4000-8000-000000000001';
const ACCOUNTS = [
  'a1000000-0000-4000-8000-000000000001',
  'a1000000-0000-4000-8000-000000000002',
  'a1000000-0000-4000-8000-000000000003',
];

test('native client runtime: WebForms validators, jQuery grid events, paging and the lookup modal', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'native-runtime-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  // The portal's own jQuery is a source web file.
  const jquery = await fs.readFile(
    path.join(path.dirname(require.resolve('jquery/package.json')), 'dist', 'jquery.min.js'),
  );
  const files = {
    'website.yml': `adx_websiteid: ${SITE}\nadx_name: Runtime`,
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: template',
    'Main.pagetemplate.yml': 'adx_pagetemplateid: template\nadx_webtemplateid: main',
    'Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'Main.webtemplate.source.html': `<script src="/jquery.min.js"></script>{% include 'entity_list' key: 'Accounts' %}{% entityform name: "Edit contact" %}`,
    'jquery.min.js.webfile.yml':
      'adx_webfileid: jquery\nadx_name: jquery.min.js\nadx_partialurl: jquery.min.js\nadx_parentpageid: home\nfilename: jquery.min.js',
    'Accounts.list.yml':
      'adx_entitylistid: 1c000000-0000-4000-8000-000000000001\nadx_name: Accounts\nadx_entityname: account\nadx_pagesize: 1\nadx_searchenabled: true',
    'Edit.basicform.yml':
      'adx_entityformid: 2c000000-0000-4000-8000-000000000001\nadx_name: Edit contact\nadx_entityname: contact\nadx_mode: 100000001',
    'Edit.basicform.custom_javascript.js': `$(document).ready(function () {
        window.validatorCount = Page_Validators.length;
        $('.entity-grid.entitylist table').attr('id', 'accountsTable');
        $(document).on('click', '#accountsTable tbody tr', function () { window.clickedRow = this.dataset.name; });
        $(document).ajaxSend(function (_event, _xhr, settings) {
          if (settings.url.includes('/entity-grid-data.json/')) window.observedGridSend = true;
        });
        $(document).ajaxComplete(function (_event, xhr, settings) {
          if (/entity-(grid|lookup-grid)-data\\.json/.test(settings.url))
            (window.gridResponses = window.gridResponses || []).push(xhr.responseJSON.PageNumber + '/' + xhr.responseJSON.ItemCount);
        });
        $('.entity-grid.entitylist').on('loaded', function () { window.listLoads = (window.listLoads || 0) + 1; });
        $('#parentcustomerid_lookupmodal section.modal').on('show.bs.modal', function () { window.lookupShown = (window.lookupShown || 0) + 1; });
      });
      $(window).on('load', function () {
        (window.pageLoads = window.pageLoads || []).push({ ready: window.validatorCount === 1, state: document.readyState });
      });`,
  };
  for (const [name, body] of Object.entries(files)) await fs.writeFile(path.join(dir, name), body);
  await fs.writeFile(path.join(dir, 'jquery.min.js'), jquery);
  const initial = {
    version: 1,
    mappings: {
      contact: {
        entitySet: 'contacts',
        idColumn: 'contactid',
        nameColumn: 'fullname',
        relationships: {
          parentcustomerid_account: { entity: 'account', from: 'parentcustomerid', to: 'accountid', many: false },
        },
      },
      account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' },
    },
    tables: {
      contact: [{ contactid: CONTACT, fullname: 'Ada' }],
      account: ACCOUNTS.map((accountid, index) => ({ accountid, name: ['Alpha', 'Beta', 'Gamma'][index] })),
    },
    permissions: [],
    settings: { permissionMode: 'permissive' },
    simulator: {
      mode: 'local',
      pageMode: 'local',
      identity: { id: CONTACT, contactId: CONTACT, fullname: 'Ada', roles: ['Editor'] },
      live: { origin: null },
      endpoints: [],
      componentSchemas: {
        Accounts: { entity: 'account', fields: [{ name: 'name', label: 'Account name' }] },
        '2c000000-0000-4000-8000-000000000001': {
          entity: 'contact',
          mode: 100000001,
          fields: [
            { name: 'fullname', label: 'Full name', required: true },
            { name: 'parentcustomerid', label: 'Organisation', type: 'lookup' },
          ],
        },
      },
    },
  };
  const app = await createSimulator({
    sourceDir: dir,
    stateFile: path.join(dir, 'state.json'),
    initial,
    watch: false,
    compat: { jqueryReadyBeforeLoad: true },
  });
  ownedFixture(t).add(() => app.close());
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const page = await browser.newPage();
  const errors = [],
    external = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (!request.url().startsWith(app.url) && !request.url().startsWith('data:')) external.push(request.url());
  });
  await page.goto(`${app.url}/?id=${CONTACT}`);
  assert.deepEqual(await page.evaluate(() => window.pageLoads), [{ ready: true, state: 'complete' }]);
  // List: rows arrive through jQuery.ajax, raise "loaded" and page natively.
  await page.waitForFunction(() => window.listLoads >= 1);
  assert.equal(await page.evaluate(() => window.observedGridSend), true);
  const list = page.locator('div.entitylist .entity-grid.entitylist');
  assert.equal(await list.locator('.view-grid tbody tr').count(), 1);
  assert.equal(await list.locator('.view-grid tbody tr td[data-attribute=name]').getAttribute('data-value'), 'Alpha');
  await list.locator('#accountsTable tbody tr').click();
  assert.equal(await page.evaluate(() => window.clickedRow), 'Alpha');
  assert.deepEqual(await page.evaluate(() => window.gridResponses), ['1/3']);
  await list.locator('.view-pagination ul.pagination a.entity-pager-next-link').click();
  await page.waitForFunction(() => window.listLoads >= 2);
  assert.equal(await list.locator('.view-grid tbody tr td[data-attribute=name]').getAttribute('data-value'), 'Beta');
  // Authored code refreshes a grid with the native jQuery "refresh" event.
  await page.evaluate(() => window.$('.entity-grid.entitylist').trigger('refresh'));
  await page.waitForFunction(() => window.listLoads >= 3);
  assert.equal(await list.locator('.view-grid tbody tr').count(), 1);
  // Quick search re-queries page 1 with begins-with semantics.
  await list.locator('.view-search input.query').fill('Ga');
  await list.locator('.view-search input.query').press('Enter');
  await page.waitForFunction(() => window.gridResponses.at(-1) === '1/1');
  assert.equal(await list.locator('.view-grid tbody tr td[data-attribute=name]').getAttribute('data-value'), 'Gamma');

  // WebForms validation globals: required validator, summary and ValidatorEnable.
  assert.equal(await page.evaluate(() => window.validatorCount), 1);
  await page.locator('#fullname').fill('');
  assert.equal(await page.evaluate(() => window.Page_ClientValidate('')), false);
  // Invalid validation schedules focus on the summary; observe it before moving on.
  await page.waitForFunction(() => document.activeElement === document.querySelector('.validation-summary a'));
  const summary = page.locator('#EntityFormPanel .validation-summary');
  assert.equal(await summary.isVisible(), true);
  assert.match(await summary.innerText(), /The form could not be submitted for the following reasons:/);
  assert.match(await summary.locator('a').first().innerText(), /Full name is a required field\./);
  assert.equal(
    await page.evaluate(() => {
      window.ValidatorEnable(document.getElementById('RequiredFieldValidatorfullname'), false);
      return window.Page_ClientValidate('');
    }),
    true,
  );
  await page.evaluate(() => window.ValidatorEnable(document.getElementById('RequiredFieldValidatorfullname'), true));
  await page.locator('#fullname').fill('Ada Lovelace');
  // Commit the field before clicking elsewhere: its change event re-validates and hides the
  // inline required message, and that layout shift between mousedown and mouseup would move
  // the release off the lookup button so no click fires.
  await page.locator('#fullname').blur();

  // Lookup modal: show.bs.modal, lookup grid service, row selection and footer Select.
  const listResponses = (await page.evaluate(() => window.gridResponses)).length;
  await page.getByRole('button', { name: 'Organisation Launch lookup modal' }).click();
  const modal = page.locator('#parentcustomerid_lookupmodal section.modal-lookup');
  try {
    await modal.locator('tr[data-name="Beta"]').waitFor();
  } catch (error) {
    t.diagnostic(
      JSON.stringify(
        await page.evaluate(() => {
          const modal = document.querySelector('#parentcustomerid_lookupmodal section.modal-lookup');
          return {
            shown: window.lookupShown,
            responses: window.gridResponses,
            modal: {
              classes: modal?.className,
              hidden: modal?.hidden,
              display: modal?.style.display,
              text: modal?.textContent,
            },
          };
        }),
      ),
    );
    t.diagnostic(JSON.stringify({ errors, external }));
    throw error;
  }
  assert.equal(await page.evaluate(() => window.lookupShown), 1);
  const hint = modal.locator('.view-grid > span[aria-label="Choose one record and click Select to continue"]');
  assert.deepEqual(
    await hint.evaluateAll((elements) =>
      elements.map((element) => [element.tabIndex, element.nextElementSibling?.tagName]),
    ),
    [[0, 'TABLE']],
  );
  assert.equal(await modal.locator('.modal-footer button.primary').isDisabled(), true);
  await modal.locator('tr[data-name="Beta"]').click();
  assert.equal(await modal.locator('tr[data-name="Beta"] [role=checkbox]').getAttribute('aria-checked'), 'true');
  await modal.locator('.modal-footer button.primary').click();
  await modal.waitFor({ state: 'hidden' });
  assert.deepEqual(
    await page.evaluate(() => [
      window.$('#parentcustomerid').val(),
      window.$('#parentcustomerid_name').val(),
      window.$('#parentcustomerid_entityname').val(),
    ]),
    [ACCOUNTS[1], 'Beta', 'account'],
  );
  assert.deepEqual(
    (await page.evaluate(() => window.gridResponses)).slice(listResponses),
    ['1/3'],
    'the lookup grid service answered one page of the three accounts',
  );
  // Native postback: success message after the page re-renders.
  await page.locator('#UpdateButton').click();
  await page.locator('#MessageLabel').filter({ hasText: 'Submission completed successfully.' }).waitFor();
  const saved = app.store.snapshot().tables.contact[0];
  assert.equal(saved.fullname, 'Ada Lovelace');
  assert.equal(saved.parentcustomerid.id, ACCOUNTS[1]);
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
});
