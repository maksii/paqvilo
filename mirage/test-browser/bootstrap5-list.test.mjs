// @test-kind unproven: invented Bootstrap 5 list exercises toolbar, access, paging and sort behavior without a linked capture
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPortalPage, reloadAsVisitor, sharedBrowser, takeDeleteOff } from './shared-browser.mjs';
import { account, accountListPage } from './account-list-fixture.mjs';

const chrome = sharedBrowser({ headless: true });
const SITE = '7c2b3c4d-1e2f-4a5b-8c6d-7e8f9a0b1c4e';
const CONTACT = 'c3000000-0000-4000-8000-000000000011';
const LIST = '3d000000-0000-4000-8000-000000000011';
const CREATE = '3e000000-0000-4000-8000-000000000011';

// A searchable list with a create page and item actions. Without the create privilege the links render disabled.
async function launch(
  t,
  { search = true, configured = true, operations = ['read', 'create', 'update', 'delete'] } = {},
) {
  const settings = {
    ViewActions: [
      {
        Type: 'CrmEntityFormView-CreateAction',
        TargetType: 1,
        RedirectWebpageId: CREATE,
        ButtonLabel: [{ LCID: 1033, Value: 'New account' }],
      },
    ],
    ItemActions: [
      {
        Type: 'CrmEntityFormView-DetailsAction',
        TargetType: 1,
        RedirectWebpageId: CREATE,
        ButtonLabel: [{ LCID: 1033, Value: 'View' }],
      },
      {
        Type: 'CrmEntityFormView-EditAction',
        TargetType: 1,
        RedirectWebpageId: CREATE,
        ButtonLabel: [{ LCID: 1033, Value: 'Edit' }],
      },
      { Type: 'CrmEntityFormView-DeleteAction', ButtonLabel: [{ LCID: 1033, Value: 'Delete' }] },
    ],
  };
  const { app, page, grid, errors, url } = await accountListPage(t, chrome.browser, {
    prefix: 'bootstrap5-list-browser-',
    site: SITE,
    contact: CONTACT,
    setting: '5e300000-0000-4000-8000-000000000011',
    files: {
      'webrole.yml': '- adx_webroleid: visitors\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true',
      'Create.webpage.yml': `adx_webpageid: ${CREATE}\nadx_name: Create\nadx_partialurl: create\nadx_parentpageid: home\nadx_pagetemplateid: list`,
      'Accounts.list.yml': `adx_entitylistid: ${LIST}\nadx_name: Accounts\nadx_entityname: account\nadx_pagesize: 3\nadx_searchenabled: ${search}\nadx_webpageforcreate: ${CREATE}\nadx_createbuttonlabel: New account${configured ? `\nadx_settings: '${JSON.stringify(settings)}'` : ''}`,
    },
    rows: [account(1, { city: 'Oslo' }), account(2), account(3, { city: 'Rome' }), account(4)],
    access: {
      operations,
      fields: [
        { name: 'name', label: 'Name' },
        { name: 'city', label: 'City' },
      ],
    },
  });
  const gridBodies = [];
  page.on(
    'request',
    (request) => request.url().includes('/_services/entity-grid-data.json/') && gridBodies.push(request.postDataJSON()),
  );
  await openPortalPage(page, url);
  return { app, page, grid, errors, gridBodies };
}

test('Bootstrap 5 lists: platform toolbar, record cells, row menus, pager and empty search', async (t) => {
  const { page, grid, errors, gridBodies } = await launch(t);
  await grid.locator('tbody tr').first().waitFor();
  // The entity_list template's grid posts its (empty) data-nl-search-filter (live requests).
  assert.equal(gridBodies[0].nlSearchFilter, '');

  // Toolbar: the create page button, then search and the configured create action.
  assert.equal(
    await grid.locator('.view-toolbar > a.btn.insert-Action-link.btn-primary.float-end.action').getAttribute('title'),
    'Create',
  );
  assert.equal(
    await grid
      .locator('.view-toolbar > .float-end.toolbar-actions > .input-group.float-start > a.create-action')
      .getAttribute('role'),
    'link',
  );
  assert.equal(await grid.locator(':scope > #SearchCountTextnull.visually-hidden').innerText(), '4 records found');
  assert.equal(await grid.locator('.view-grid > table').getAttribute('class'), 'table');
  assert.match(await grid.locator('thead th').first().getAttribute('style'), /^width:\d+(\.\d+)?%;$/);

  // Cells: an absent value is an unlabelled cell; the primary link opens the edit page.
  const second = grid.locator('tbody tr').nth(1);
  assert.deepEqual(
    await second
      .locator('td')
      .nth(1)
      .evaluate((cell) => cell.getAttributeNames().sort()),
    ['aria-label', 'data-th'],
  );
  const link = grid.locator('tbody tr').first().locator('td').first().locator('a.details-link');
  assert.deepEqual(
    [await link.getAttribute('data-bs-toggle'), await link.getAttribute('title')],
    ['tooltip', 'View details'],
  );
  const menu = grid.locator('tbody tr').first().locator('.dropdown.action');
  assert.equal(await menu.locator('button').getAttribute('class'), 'btn btn-default btn-md aria-exp');
  assert.equal(await menu.locator('a.details-link').getAttribute('class'), 'details-link dropdown-item');

  // Pager: Bootstrap 5 page items with < and >.
  assert.deepEqual(
    await grid
      .locator('.view-pagination .pagination li')
      .evaluateAll((items) => items.map((item) => [item.className, item.textContent])),
    [
      ['page-item disabled', '<'],
      ['page-item active', '1'],
      ['page-item', '2'],
      ['page-item', '>'],
    ],
  );

  // Opening a dialog appends the Bootstrap 5 status announcer to the body.
  assert.equal(await page.locator('#modal-status-announcer').count(), 0);
  await menu.locator('a.delete-link').evaluate((link) => link.click());
  await grid.locator('.modal-delete.show').waitFor();
  assert.equal(
    await page.locator("body > .modal-backdrop + #modal-status-announcer.sr-only[role='status']").innerText(),
    'Dialog opened',
  );
  await page.keyboard.press('Escape');

  // A search keeps a leading wildcard (live posts "*Alpha"); without results the body goes and the
  // empty message is announced. The list filters by no user column: filter stays null.
  await grid.locator('input.query').fill('*Zzz');
  assert.equal(await grid.locator('input.query').inputValue(), '*Zzz');
  await grid.locator('input.query').press('Enter');
  await grid.locator(".view-empty[role='status']").waitFor();
  assert.deepEqual([gridBodies.at(-1).search, gridBodies.at(-1).filter], ['*Zzz', null]);
  assert.equal(await grid.locator('.view-grid table tbody').count(), 0);
  assert.equal(await grid.locator('.view-pagination').evaluate((pager) => pager.style.display), 'none');
  assert.equal(await grid.locator('.view-pagination li').count(), 4);
  assert.deepEqual(errors, []);
});

for (const visitor of [false, true])
  // @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: a refused Delete closes the dialog, shows the message of the portal and keeps the row without a new grid request; the page of a visitor who is not signed in leaves for the sign-in instead
  test(`Bootstrap 5 lists: a refused Delete ${visitor ? 'sends a visitor to the sign-in' : 'shows a contact the message of the portal'}`, async (t) => {
    const { app, page, grid, gridBodies, errors } = await launch(t);
    await grid.locator('tbody tr').first().waitFor();
    const count = app.store.tableRows('account').length;
    if (visitor) {
      await reloadAsVisitor(page, app);
      await grid.locator('tbody tr a.delete-link').first().waitFor({ state: 'attached' });
    }
    await takeDeleteOff(app);
    const requests = gridBodies.length;
    const shown = await grid.locator('tbody tr').count();
    const answer = page.waitForResponse((response) => response.url().includes('/_services/entity-grid-delete/'));
    await grid
      .locator('tbody tr a.delete-link')
      .first()
      .evaluate((link) => link.click());
    await grid.locator('.modal-delete.show').waitFor();
    await grid.locator('.modal-delete .modal-footer button.primary').click();
    assert.equal((await answer).status(), visitor ? 200 : 403);
    if (visitor) {
      await page.waitForURL((url) => /\/signin$/i.test(url.pathname) && url.searchParams.has('ReturnUrl'));
      assert.equal(app.store.tableRows('account').length, count);
      return;
    }
    const alert = page.locator('.notifications > .notification.alert.alert-danger.error.alert-dismissible');
    await alert.waitFor();
    await grid.locator('.modal-delete').waitFor({ state: 'hidden' });
    assert.deepEqual([gridBodies.length, await grid.locator('tbody tr').count()], [requests, shown]);
    assert.match(
      await alert.innerText(),
      /Permission Denied\. You do not have the appropriate Table Permissions to delete this record\./,
    );
    assert.equal(app.store.tableRows('account').length, count);
    assert.deepEqual(errors, []);
  });

// A list without search or grid settings: the record-count announcer still follows the grid and the
// dialogs carry the platform defaults.
test('Bootstrap 5 lists without settings: announcer and default dialogs', async (t) => {
  const { grid, errors } = await launch(t, { search: false, configured: false });
  await grid.locator('tbody tr').first().waitFor();
  assert.equal(await grid.getAttribute('data-column-width-style'), '');
  assert.equal(await grid.locator(':scope > #SearchCountTextnull.visually-hidden').innerText(), '4 records found');
  assert.equal(await grid.locator('.modal-form-insert .form-loading > span.fa-spinner.fa-spin.fa-4x').count(), 1);
  assert.equal(await grid.locator('.modal-error .modal-body > p').innerText(), "We're sorry, an error has occurred.");
  assert.equal(
    await grid.locator('.modal-deactivate .modal-body > p').innerText(),
    'Are you sure you want to deactivate this record?',
  );
  assert.equal(
    await grid.locator('.modal-resolvecase input.resolution-input').getAttribute('aria-label'),
    'Resolution (required)',
  );
  assert.deepEqual(
    await grid.locator('.modal-delete .modal-footer button').evaluateAll((els) => els.map((el) => el.className)),
    ['primary btn btn-primary ', 'cancel btn btn-default '],
  );
  assert.deepEqual(errors, []);
});

// A list the user may not read: the access-denied message, no record-count announcer and a hidden pager (live DOM).
test('Bootstrap 5 lists without read permission: access denied, no announcer, hidden pager', async (t) => {
  const { grid, errors } = await launch(t, { operations: ['update'] });
  await grid.locator('.view-access-denied').waitFor({ state: 'visible' });
  assert.equal(await grid.locator("[id^='SearchCountText']").count(), 0);
  assert.equal(await grid.locator('.view-pagination').evaluate((pager) => pager.style.display), 'none');
  assert.deepEqual(errors, []);
});

// Sorting re-marks the existing header in place (live DOM): the clicked column gets "sort-asc sort"
// and a bare arrow, the previous column loses its arrow and classes, hints stay, links keep style="".
test('Bootstrap 5 lists: a header sort re-marks the header in place', async (t) => {
  const { grid, errors, gridBodies } = await launch(t);
  await grid.locator('tbody tr').first().waitFor();
  const headers = grid.locator('thead th');
  // Sort by Name, then by City: Name loses its arrow and classes but keeps its text and hint.
  await headers.nth(0).locator('a').click();
  await grid.locator('thead th.sort-asc').nth(0).waitFor();
  await grid
    .page()
    .waitForFunction(() => document.querySelector('.entity-grid thead th a')?.getAttribute('style') === '');
  await headers.nth(1).locator('a').click();
  await grid
    .page()
    .waitForFunction(() => document.querySelectorAll('.entity-grid thead th')[1].classList.contains('sort'));
  await grid.locator('thead th.sort-asc', { hasText: 'City' }).waitFor();
  await grid
    .page()
    .waitForFunction(() => document.querySelector('.entity-grid thead th a')?.getAttribute('style') === '');
  assert.equal(gridBodies.at(-1).sortExpression, 'city ASC');
  assert.deepEqual(
    await headers
      .nth(1)
      .evaluate((th) => [th.className, th.getAttribute('aria-sort'), th.querySelector('a').innerHTML]),
    [
      'sort-enabled sort-asc sort',
      'ascending',
      'City <span class="fa fa-arrow-up"></span><span class="visually-hidden sort-hint">. sort descending</span>',
    ],
  );
  assert.deepEqual(
    await headers
      .nth(0)
      .evaluate((th) => [th.className, th.hasAttribute('aria-sort'), th.querySelector('a').innerHTML]),
    ['sort-enabled', false, 'Name <span class="visually-hidden sort-hint">. sort descending</span>'],
  );
  assert.deepEqual(errors, []);
});
