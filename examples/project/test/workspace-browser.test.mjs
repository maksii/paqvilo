// @test-kind contract: custom workspaces of the example project, their search, page lookups, retained selections and related notes in a browser
import { ownedFixture } from 'paqvilo/mirage/testing/owned-fixture.mjs';
import { sdkMessages } from '../pack/dataverse-plugins.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { openDemo, project } from './demo-browser.mjs';
import { signInContext } from 'paqvilo/mirage/testing/session.mjs';

async function observeWorkspaceMenus(page) {
  await page.addInitScript(() => {
    const events = [];
    window.__workspaceMenuEvents = events;
    const record = (event) => {
      const container = document.querySelector('#Contacts .dropdown.action.open'),
        toggle = container?.querySelector('button'),
        rect = toggle?.getBoundingClientRect();
      events.push({
        at: Math.round(performance.now()),
        type: event.type,
        target: event.target?.tagName,
        targetId: event.target?.id,
        scrollX,
        scrollY,
        open: Boolean(container),
        baseline: container?.__ppMenuScrollPosition,
        button: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
        rows: document.querySelectorAll('#Contacts tbody tr[data-id]').length,
        ...(event.type === 'hide' ? { stack: new Error().stack } : {}),
      });
      if (events.length > 100) events.shift();
    };
    for (const type of ['scroll', 'resize', 'click']) window.addEventListener(type, record, true);
    document.addEventListener('DOMContentLoaded', () => {
      window.jQuery?.(document).on('show.bs.dropdown hide.bs.dropdown', record);
      new MutationObserver((changes) => {
        if (changes.some((change) => change.target?.closest?.('#Contacts'))) record({ type: 'grid-mutation' });
      }).observe(document.documentElement, { childList: true, subtree: true });
    });
  });
}

async function reportWorkspaceFailure(page) {
  if (!page || page.isClosed()) return;
  // Capture before cleanup. Read the real menu and scroll state without changing
  // focus, layout or timing of the native controls under test.
  let timer;
  try {
    const snapshot = await Promise.race([
      page.evaluate(() => ({
        viewport: {
          width: innerWidth,
          height: innerHeight,
          clientWidth: document.documentElement.clientWidth,
          scrollHeight: document.documentElement.scrollHeight,
          scrollX,
          scrollY,
        },
        active: document.activeElement
          ? {
              tag: document.activeElement.tagName,
              id: document.activeElement.id,
              className: document.activeElement.className,
            }
          : null,
        events: window.__workspaceMenuEvents ?? [],
        rows: [...document.querySelectorAll('#Contacts tbody tr[data-id]')].map((row) => ({
          id: row.dataset.id,
          text: row.innerText.slice(0, 160),
          actions: [...row.querySelectorAll('.dropdown.action')].map((container) => ({
            className: container.className,
            expanded: container.querySelector('button')?.getAttribute('aria-expanded'),
            baseline: container.__ppMenuScrollPosition,
            menu: container.querySelector('.dropdown-menu')?.outerHTML.slice(0, 3000),
          })),
        })),
      })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ unavailable: 'Browser diagnostic read exceeded 2 seconds.' }), 2000);
      }),
    ]);
    console.error('Workspace browser failure diagnostics: ' + JSON.stringify(snapshot));
  } catch (error) {
    console.error('Workspace browser diagnostics unavailable: ' + error.message);
  } finally {
    clearTimeout(timer);
  }
}

test('custom workspaces search and page lookups, retain selections and edit related notes', async (t) => {
  let diagnosticPage,
    completed = false;
  ownedFixture(t).add(async () => {
    if (!completed) await reportWorkspaceFailure(diagnosticPage);
  });
  const source = await fs.readFile(
    path.join(project, 'portal/web-pages/pcf-account/PCF-account.webpage.copy.html'),
    'utf8',
  );
  const id = /codecomponent name:([0-9a-f-]{36})/i.exec(source)[1];
  const { sim, browser, context } = await openDemo(t, {
    observed: {
      sdkMessages,
      codeComponents: { [id]: 'exa_ExamplePages.ExampleAccountFields' },
      evidence: 'Sample component tag and manifest',
    },
  });
  await signInContext(context, sim, 'a4300000-0000-4000-8000-000000002001');
  const page = await context.newPage(),
    errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  diagnosticPage = page;
  await observeWorkspaceMenus(page);
  const account = 'a4300000-0000-4000-8000-000000001001';
  const ready = () =>
    page
      .waitForFunction(() => document.querySelector('[data-account-form]')?.dataset.ready === 'true')
      .catch(async (cause) => {
        throw new Error(
          'Workspace did not become ready: ' +
            (await page.locator('[data-status]').evaluateAll((nodes) => nodes[0]?.textContent ?? null)) +
            '; browser errors: ' +
            errors.join(', '),
          { cause },
        );
      });
  for (const approach of ['web-api', 'pcf']) {
    await page.goto(sim.url + '/approach/' + approach + '/');
    await page.locator('[data-account-rows] tr').first().waitFor();
    assert.equal(await page.locator('[data-account-rows] tr').count(), 8);
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-account-rows] tr').length === 2);
    assert.ok(await page.getByRole('button', { name: 'Previous', exact: true }).isEnabled());
    assert.ok(await page.getByRole('button', { name: 'Next', exact: true }).isDisabled());
    await page.goto(sim.url + '/approach/' + approach + '/account/?id=' + account + '&mode=edit');
    await ready();
    const accountName = page.locator('[data-account-form] [name=name]'),
      originalName = await accountName.inputValue();
    await accountName.fill('AB');
    const rejectedWrite = page.waitForResponse(
      (response) =>
        response.url() === sim.url + '/_api/accounts(' + account + ')' && response.request().method() === 'PATCH',
    );
    await page.getByRole('button', { name: 'Save account', exact: true }).click();
    const rejection = await rejectedWrite;
    assert.equal(rejection.status(), 400);
    assert.equal((await rejection.json()).error.innererror.message, 'Account name must contain at least 3 characters.');
    await page
      .locator('[data-status]')
      .filter({ hasText: 'Account name must contain at least 3 characters.' })
      .waitFor();
    const unchanged = await context.request.get(sim.url + '/_api/accounts(' + account + ')?$select=name');
    assert.equal(
      (await unchanged.json()).name,
      originalName,
      'both custom approaches preserve the account after plugin validation',
    );
    assert.equal(new URL(page.url()).searchParams.get('mode'), 'edit');
    await accountName.fill(originalName);
    await page.getByRole('button', { name: 'Choose parent account', exact: true }).click();
    const dialog = page.locator('.demo-lookup-modal');
    await dialog.locator('[data-lookup-results] tr').first().waitFor();
    assert.equal(await dialog.locator('[data-lookup-results] tr').count(), 6);
    assert.ok(await dialog.getByRole('button', { name: 'Next', exact: true }).isEnabled());
    await dialog.getByRole('button', { name: 'Next', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-lookup-previous]')?.disabled === false);
    assert.equal(await dialog.locator('[data-lookup-results] tr').count(), 5);
    await dialog.getByRole('button', { name: 'Previous', exact: true }).click();
    await dialog.locator('[name=lookup-search]').fill('Cedar');
    await dialog.locator('[name=lookup-search]').press('Enter');
    await dialog.getByText('Cedar Commerce', { exact: true }).waitFor();
    assert.equal(await dialog.locator('[data-lookup-results] tr').count(), 1);
    await dialog.getByRole('button', { name: 'Select', exact: true }).focus();
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(
      await page.locator('[data-field=parentaccountid] .demo-lookup-display').inputValue(),
      'Cedar Commerce',
    );
    await page.getByRole('button', { name: 'Save account', exact: true }).click();
    await page.waitForURL((url) => !url.searchParams.has('mode'));
    await ready();
    assert.equal(
      await page.locator('[data-field=parentaccountid] .demo-lookup-display').inputValue(),
      'Cedar Commerce',
    );
    assert.ok(await page.getByRole('button', { name: 'Choose parent account', exact: true }).isDisabled());
    // An emptied lookup is saved with a DELETE of its reference: the portal refuses a bind of null.
    await page.goto(sim.url + '/approach/' + approach + '/account/?id=' + account + '&mode=edit');
    await ready();
    await page.getByRole('button', { name: 'Clear parent account', exact: true }).click();
    await page.getByRole('button', { name: 'Save account', exact: true }).click();
    await page.waitForURL((url) => !url.searchParams.has('mode'));
    await ready();
    assert.equal(await page.locator('[data-field=parentaccountid] .demo-lookup-display').inputValue(), '');
    await page.locator('[name=contact-search]').fill('Example');
    await page.locator('[data-contact-query]').getByRole('button', { name: 'Search', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-contact-rows] tr').length === 1);
    await page.locator('[name=contact-search]').fill('No matching person');
    await page.locator('[data-contact-query]').getByRole('button', { name: 'Search', exact: true }).click();
    await page.locator('[data-contact-empty]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-contact-rows] tr').count(), 0);
    const note = page.locator('[data-note-list] .demo-note').first();
    await note.getByRole('button', { name: 'Edit', exact: true }).click();
    const noteDialog = page.locator('[data-note-edit-dialog]');
    await noteDialog.locator('[name=subject]').fill('Reviewed note');
    await noteDialog.locator('[name=notetext]').fill('Reviewed text');
    await noteDialog.getByRole('button', { name: 'Save note', exact: true }).click();
    await page.locator('[data-note-list]').getByText('Reviewed note', { exact: true }).waitFor();
    const downloads = page.locator('[data-note-list] [data-download-note]');
    assert.equal(await downloads.count(), 1, 'editing note text preserves its existing attachment');
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'mobile workspace must not overflow horizontally',
    );
    await page.setViewportSize({ width: 1440, height: 1000 });
  }
  await page.goto(sim.url + '/approach/out-of-the-box/');
  await page.locator('.entity-grid tbody tr[data-id]').first().waitFor();
  const nativeCreate = page.locator('.entity-grid a[href*="mode=create"]');
  assert.equal(await nativeCreate.count(), 1, 'native list exposes one Create action');
  assert.equal((await nativeCreate.innerText()).trim(), 'New account');
  await nativeCreate.click();
  await page.waitForURL(
    (url) => url.pathname === '/approach/out-of-the-box/account/' && url.searchParams.get('mode') === 'create',
  );
  await page.locator('#name').fill('  Native Acceptance Account  ');
  await page.getByRole('button', { name: 'Save account', exact: true }).click();
  await page.waitForURL((url) => url.searchParams.has('id') && !url.searchParams.has('mode'));
  const nativeAccount = new URL(page.url()).searchParams.get('id'),
    createdAccount = await context.request.get(
      sim.url + '/_api/accounts(' + nativeAccount + ')?$select=name,tickersymbol',
    );
  assert.equal(createdAccount.status(), 200);
  const nativeSaved = await createdAccount.json();
  assert.equal(nativeSaved.name, 'Native Acceptance Account');
  assert.equal(nativeSaved.tickersymbol, 'NATIVEACCE');
  assert.equal(
    (
      await context.request.delete(sim.url + '/_api/accounts(' + nativeAccount + ')', {
        headers: { __RequestVerificationToken: sim.state().csrf },
      })
    ).status(),
    204,
  );
  // Wide native tables scroll within their grid, including a subgrid inside FormXml's section table.
  await page.setViewportSize({ width: 390, height: 844 });
  for (const route of ['/approach/out-of-the-box/', '/approach/out-of-the-box/account/?id=' + account + '&mode=edit']) {
    await page.goto(sim.url + route);
    const grid = route.includes('/account/') ? page.locator('#Contacts') : page.locator('.entity-grid').first();
    await grid.locator('tbody tr[data-id]').first().waitFor();
    const viewport = await page.evaluate(() => ({
      width: innerWidth,
      content: document.documentElement.scrollWidth,
      grids: [...document.querySelectorAll('.view-grid')].map((node) => ({
        width: node.clientWidth,
        content: node.scrollWidth,
        overflow: getComputedStyle(node).overflowX,
      })),
      outside: [...document.querySelectorAll('body *')]
        .filter((node) => node.getBoundingClientRect().right > innerWidth)
        .slice(0, 8)
        .map((node) => ({ tag: node.tagName, className: node.className, width: node.getBoundingClientRect().width })),
    }));
    assert.ok(
      viewport.content <= viewport.width,
      route + ' keeps its native table inside the mobile viewport: ' + JSON.stringify(viewport),
    );
    const scroll = await grid.locator('.view-grid').evaluate((node) => {
      node.scrollLeft = node.scrollWidth;
      return { width: node.clientWidth, content: node.scrollWidth, left: node.scrollLeft };
    });
    assert.ok(
      scroll.content > scroll.width && scroll.left > 0,
      'all native columns remain reachable through horizontal grid scrolling',
    );
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  const reader = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await signInContext(reader, sim, 'a4300000-0000-4000-8000-000000002002');
  const readerPage = await reader.newPage();
  await readerPage.goto(sim.url + '/approach/out-of-the-box/');
  await readerPage.locator('.entity-grid tbody tr[data-id]').first().waitFor();
  await readerPage.goto(sim.url + '/approach/out-of-the-box/account/?mode=create');
  await readerPage
    .locator('.crmEntityFormView .alert-danger')
    .filter({ hasText: "You don't have the appropriate permissions." })
    .waitFor();
  assert.equal(
    await readerPage.locator('#name').count(),
    0,
    'a role without Create permission sees the create access-denied message instead of the form',
  );
  const readerRows = await reader.request.get(sim.url + '/_api/accounts?$select=accountid');
  assert.equal((await readerRows.json()).value.length, 12, 'rejected native Create adds no account');
  await reader.close();
  await page.goto(sim.url + '/approach/out-of-the-box/account/?id=' + account + '&mode=edit');
  await page.locator('#Contacts tbody tr[data-id]').first().waitFor();
  const search = page.locator('#Contacts .view-search input.query');
  await search.fill('Alex Example*');
  await search.press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('#Contacts tbody tr[data-id]').length === 1);
  const geometry = await search.evaluate((node) => ({
    input: node.getBoundingClientRect().width,
    toolbar: node.closest('.view-search').getBoundingClientRect().width,
  }));
  assert.ok(
    geometry.input > 100 && geometry.input < geometry.toolbar,
    'native subgrid search input fits beside its button',
  );
  await page.locator('#parentaccountid_name').locator('..').locator('.launchentitylookup').click();
  const lookup = page.locator('.modal-lookup:visible');
  await lookup.locator('.view-grid tbody tr[data-id]').first().waitFor();
  assert.equal(
    await lookup.locator('.view-error:visible').count(),
    0,
    'successful native lookup must not display its fallback error message',
  );
  await lookup.locator('input.query').fill('Fieldstone*');
  await lookup.getByRole('button', { name: 'Search Results', exact: true }).click();
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('.modal-lookup'))
      .filter((modal) => modal.getClientRects().length && getComputedStyle(modal).display !== 'none')
      .some((modal) => modal.querySelectorAll('.view-grid tbody tr[data-id]').length === 1),
  );
  await lookup.getByText('Fieldstone Consulting', { exact: true }).waitFor();
  assert.equal(await lookup.locator('.view-grid tbody tr[data-id]').count(), 1);
  await lookup.locator('.view-grid tbody tr[data-id]').click();
  await lookup.getByRole('button', { name: 'Select', exact: true }).click();
  await lookup.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#parentaccountid_name').inputValue(), 'Fieldstone Consulting');
  await search.fill('');
  await search.press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('#Contacts tbody tr[data-id]').length === 2);
  // The form's own script names the parent account when the form document is ready, which is after its fields exist.
  // A script added to the end of that document is held until the test has seen the fields, so every run reads the
  // name across that gap.
  let releaseFormDocument;
  const formDocumentHeld = new Promise((resolve) => {
    releaseFormDocument = resolve;
  });
  const holdScript = async (route) => {
    await formDocumentHeld;
    await route.fulfill({ contentType: 'text/javascript', body: '' });
  };
  const endWithHeldScript = async (route) => {
    const request = route.request();
    if (request.resourceType() !== 'document' || request.frame() === page.mainFrame()) return route.fallback();
    // route.fetch() sends the request from Playwright without the Fetch Metadata the browser sends with this
    // same-origin frame navigation; Mirage binds the form's request token to the browser only on a browser request.
    const response = await route.fetch({
      headers: {
        ...request.headers(),
        'sec-fetch-dest': 'iframe',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-site': 'same-origin',
      },
    });
    const body = (await response.text()).replace('</body>', '<script src="/held-form-script.js"></script></body>');
    return route.fulfill({ response, body });
  };
  await page.route('**/held-form-script.js', holdScript);
  await page.route('**/*', endWithHeldScript);
  await page.getByText('New contact', { exact: true }).click();
  const modal = page.locator('.modal-form-insert:visible');
  await modal.waitFor();
  assert.ok(
    parseFloat(await modal.locator('.modal-title').evaluate((node) => getComputedStyle(node).fontSize)) <= 22,
    'native modal title uses compact type',
  );
  const createFrame = page.frameLocator('.modal-form-insert iframe');
  await createFrame.locator('#lastname').waitFor();
  assert.equal(await createFrame.locator('#parentcustomerid_name').inputValue(), '', 'the form document is not ready');
  releaseFormDocument();
  await page.waitForFunction(
    () =>
      document.querySelector('.modal-form-insert iframe')?.contentDocument?.querySelector('#parentcustomerid_name')
        ?.value,
  );
  await page.unroute('**/*', endWithHeldScript);
  await page.unroute('**/held-form-script.js', holdScript);
  assert.equal(
    await createFrame.locator('#parentcustomerid').inputValue(),
    account,
    'native contact create receives its actual parent account',
  );
  assert.equal(
    await createFrame.locator('#parentcustomerid_name').inputValue(),
    await page.locator('#name').inputValue(),
    'native contact create shows the actual parent record name',
  );
  const lookupFits = await createFrame.locator('#parentcustomerid_name').evaluate((input) => {
    const style = getComputedStyle(input),
      canvas = document.createElement('canvas'),
      context = canvas.getContext('2d');
    context.font = style.font;
    return (
      input.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) >=
      context.measureText(input.value).width
    );
  });
  assert.ok(lookupFits, 'native contact account name fits beside accessible lookup controls');
  await createFrame.locator('#firstname').fill('Native');
  await createFrame.locator('#lastname').fill('Acceptance');
  await createFrame.getByRole('button', { name: 'Save contact', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  const contact = page.locator('#Contacts tbody tr[data-id]').filter({ hasText: 'Native Acceptance' });
  await contact.waitFor();
  const contactId = await contact.getAttribute('data-id');
  const contactAction = async (name) => {
    await contact.evaluate((row) => row.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await contact.locator('button').click();
    await contact.getByRole('menuitem', { name, exact: true }).click();
  };
  const persisted = await context.request.get(
    sim.url + '/_api/contacts(' + contactId + ')?$select=_parentcustomerid_value',
  );
  assert.equal(persisted.status(), 200);
  assert.equal(
    (await persisted.json())._parentcustomerid_value,
    account,
    'native create persists the account relationship',
  );
  await contactAction('Edit');
  const editModal = page.locator('.modal-form-edit:visible'),
    editFrame = page.frameLocator('.modal-form-edit iframe');
  await editFrame.locator('#jobtitle').waitFor();
  await editFrame.locator('#jobtitle').fill('Native reviewer');
  assert.equal(await search.inputValue(), '', 'finishing the create dialog must not redirect typing into grid search');
  assert.equal(await editFrame.locator('#jobtitle').inputValue(), 'Native reviewer');
  await editFrame.getByRole('button', { name: 'Save contact', exact: true }).click();
  await editModal.waitFor({ state: 'hidden' });
  await contact.getByText('Native reviewer', { exact: true }).waitFor();
  await contactAction('View');
  const readModal = page.locator('.modal-form-details:visible'),
    readFrame = page.frameLocator('.modal-form-details iframe');
  await readFrame.locator('#jobtitle').waitFor();
  assert.equal(await readFrame.locator('#jobtitle').inputValue(), 'Native reviewer');
  assert.equal(await readFrame.locator('#parentcustomerid').inputValue(), account);
  assert.ok(!(await readFrame.locator('#lastname').isEditable()));
  await readModal.getByRole('button', { name: 'Close', exact: true }).first().click();
  await readModal.waitFor({ state: 'hidden' });
  await contactAction('Delete');
  const deleteModal = page.locator('.modal-delete:not(.modal-deletenote):visible');
  await deleteModal.getByRole('button', { name: 'Delete', exact: true }).click();
  await deleteModal.waitFor({ state: 'hidden' });
  await contact.waitFor({ state: 'detached' });
  assert.equal(await page.locator('#Contacts tbody tr[data-id]').count(), 2);

  assert.deepEqual(errors, []);
  completed = true;
});
