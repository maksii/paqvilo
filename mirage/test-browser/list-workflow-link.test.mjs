// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, by a signed-in contact with Read alone in Global scope: a classic Bootstrap 5 list draws the link of a workflow action with WorkflowId, sends its request at once without a dialog, shows no message and asks its data again; a row that the criterion does not find has an empty action cell
import assert from 'node:assert/strict';
import test from 'node:test';
import { signInContext } from '../testing/session.mjs';
import {
  ALPHA,
  ALPHA_ONLY,
  BETA,
  CONTACT,
  SITE,
  WORKFLOW,
  label,
  runAction,
  workflowLinkSite,
} from '../test/support/workflow-link-site.mjs';
import { openPortalPage, sharedBrowser } from './shared-browser.mjs';

const shared = sharedBrowser({ headless: true });
const EXECUTE = `/_services/execute-workflow/${SITE}`;

async function openList(t, { criterion, extra, dialog, actions } = {}) {
  const { app, status } = await workflowLinkSite(t, {
    dialog,
    actions: actions ?? [
      runAction({ FilterCriteria: criterion, ...extra }),
      { Type: 'CrmEntityFormView-DeleteAction' },
      { Type: 'DeactivateAction' },
    ],
  });
  const page = await shared.page(t);
  await signInContext(page.context(), app, CONTACT, { roles: ['Member'] });
  const services = [];
  const data = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/_services/')) services.push(pathname.split('/')[2]);
  });
  page.on('response', (response) => {
    if (response.url().includes('/entity-grid-data.json/')) data.push(response);
  });
  await openPortalPage(page, `${app.url}/`);
  await page.locator(`tr[data-id="${BETA}"]`).waitFor();
  return {
    page,
    status,
    services,
    data,
    cell: (row) => page.locator(`tr[data-id="${row}"] td[aria-label="action menu"]`),
  };
}

test('a reader gets the workflow link alone, and it runs at once', async (t) => {
  const { page, status, services, cell } = await openList(t);
  const links = await cell(ALPHA)
    .locator('a')
    .evaluateAll((elements) =>
      elements.map((element) => ({
        text: element.textContent,
        ...Object.fromEntries(
          ['class', 'role', 'tabindex', 'href', 'title', 'data-workflowid', 'data-url'].map((name) => [
            name,
            element.getAttribute(name),
          ]),
        ),
      })),
    );
  assert.deepEqual(links, [
    {
      text: 'Approve',
      class: 'workflow-link dropdown-item',
      role: 'menuitem',
      tabindex: '-1',
      href: '#',
      title: 'Approve',
      'data-workflowid': WORKFLOW,
      'data-url': EXECUTE,
    },
  ]);
  await page.evaluate(() => (globalThis.samePage = true));
  for (const expected of [11, 21]) {
    services.length = 0;
    await cell(ALPHA).locator('button').click();
    const refreshed = page.waitForResponse((response) => response.url().includes('/entity-grid-data.json/'));
    const [request] = await Promise.all([
      page.waitForRequest((candidate) => candidate.url().endsWith(EXECUTE)),
      cell(ALPHA).locator('a.workflow-link').click(),
    ]);
    assert.equal(
      request.postData(),
      `{"workflow":{"LogicalName":"workflow","Id":"${WORKFLOW}"},"entity":{"LogicalName":"contoso_widget","Id":"${ALPHA}"}}`,
    );
    const headers = await request.allHeaders();
    assert.deepEqual([headers.accept, headers['x-requested-with']], ['*/*', 'XMLHttpRequest']);
    assert.match(headers['content-type'], /^application\/json/);
    assert.ok(headers.__requestverificationtoken);
    assert.equal((await request.response()).status(), 204);
    await refreshed;
    await cell(ALPHA).locator('a.workflow-link').waitFor({ state: 'attached' });
    assert.deepEqual(services, ['execute-workflow', 'entity-grid-data.json']);
    assert.equal(status(ALPHA), expected);
  }
  assert.equal(await page.evaluate(() => globalThis.samePage), true);
  assert.equal(await page.locator('.modal.show, .notifications .alert').count(), 0);
});

test('a row that the criterion does not find has an empty action cell', async (t) => {
  const { data, cell } = await openList(t, { criterion: ALPHA_ONLY });
  assert.equal(await cell(ALPHA).locator('a.workflow-link').count(), 1);
  assert.equal(await cell(BETA).innerHTML(), '');
  const { DisabledItemActionLinks: disabled } = await data[0].json();
  assert.deepEqual(
    disabled.map((entry) => entry.EntityId),
    [BETA],
  );
});

const TEXTS = {
  Confirmation: label('Approve "alpha" & more?'),
  WorkflowDialogTitle: label('Own title'),
  WorkflowDialogPrimaryButtonText: label('Start'),
  WorkflowDialogCloseButtonText: label('Not now'),
};
const GRID_DIALOG = {
  Type: 'WorkflowModal',
  Title: label('Grid title'),
  PrimaryButtonText: label('Grid run'),
  DismissButtonSrText: label('Grid dismiss'),
  CloseButtonText: label('Grid close'),
  Size: 1,
  CssClass: 'grid-dialog',
  TitleCssClass: 'grid-title',
  PrimaryButtonCssClass: 'grid-run',
  CloseButtonCssClass: 'grid-close',
};
const dialogData = (link) => link.evaluate((element) => ({ ...element.dataset }));
// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: ShowModal 1 without texts, also with a WorkflowDialog on the list, a Confirmation alone with and without ShowModal 1 and all own texts without ShowModal open no dialog; the link holds data-modal and the confirmation only with all texts
test('neither ShowModal 1 alone nor texts without it open a dialog', async (t) => {
  const shown = { modal: '0', modalConfirmation: 'Approve "alpha" & more?' };
  for (const [extra, expected, dialog] of [
    [{ ShowModal: 1 }, {}],
    [{ ShowModal: 1 }, {}, GRID_DIALOG],
    [{ Confirmation: TEXTS.Confirmation }, {}],
    [{ ShowModal: 1, Confirmation: TEXTS.Confirmation }, {}],
    [TEXTS, shown],
  ]) {
    const { page, status, cell } = await openList(t, { extra, dialog });
    const link = cell(ALPHA).locator('a.workflow-link');
    assert.deepEqual(await dialogData(link), { workflowid: WORKFLOW, url: EXECUTE, ...expected });
    await cell(ALPHA).locator('button').click();
    const answer = page.waitForResponse((response) => response.url().endsWith(EXECUTE));
    await link.click();
    assert.equal((await answer).status(), 204);
    assert.equal(status(ALPHA), 11);
    assert.equal(await page.locator('.modal.show').count(), 0);
  }
});

const openDialog = async (page, cell) => {
  await cell(ALPHA).locator('button').click();
  await cell(ALPHA).locator('a.workflow-link').click();
  const dialog = page.locator('.modal-run-workflow.show');
  await dialog.waitFor();
  return dialog;
};
const shownTexts = async (dialog) => [
  await dialog.locator('.modal-title').textContent(),
  await dialog.locator('.modal-body').textContent(),
  ...(await dialog.locator('.modal-footer button').allTextContents()),
];
const QUESTION = '<p>Are you sure you want to run this workflow?</p>';
const PLATFORM_TEXTS = [' Run workflow', QUESTION, 'Run workflow', 'Cancel'];
// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: ShowModal 1 with a Confirmation and all own texts opens the dialog of the list first. It shows the Confirmation with its markup and ignores the own title and button texts; Cancel sends nothing, the primary button sends the request of a link without a dialog
test('ShowModal 1 with a Confirmation and own texts asks first, in the dialog of the platform', async (t) => {
  const { page, status, services, cell } = await openList(t, {
    extra: { ...TEXTS, ShowModal: 1, Confirmation: label('own question <b>bold</b>') },
  });
  const unused = page.locator('.modal-run-workflow .modal-body');
  assert.equal(await unused.textContent(), '<p>Are you sure you want to run this workflow?</p>');
  assert.deepEqual(await dialogData(cell(ALPHA).locator('a.workflow-link')), {
    workflowid: WORKFLOW,
    url: EXECUTE,
    modal: '1',
    modalConfirmation: 'own question <b>bold</b>',
  });
  services.length = 0;
  const dialog = await openDialog(page, cell);
  assert.equal(await dialog.locator('.modal-title').textContent(), ' Run workflow');
  assert.equal(await dialog.locator('.modal-body').innerHTML(), 'own question <b>bold</b>');
  assert.deepEqual(await dialog.locator('.modal-footer button').allTextContents(), ['Run workflow', 'Cancel']);
  await dialog.locator('button.cancel').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual([status(ALPHA), services], [1, []]);
  await openDialog(page, cell);
  const refreshed = page.waitForResponse((response) => response.url().includes('/entity-grid-data.json/'));
  const sent = page.waitForRequest((request) => request.url().endsWith(EXECUTE));
  await dialog.locator('button.primary').click();
  const request = await sent;
  assert.equal(
    request.postData(),
    `{"workflow":{"LogicalName":"workflow","Id":"${WORKFLOW}"},"entity":{"LogicalName":"contoso_widget","Id":"${ALPHA}"}}`,
  );
  assert.equal((await request.response()).status(), 204);
  await refreshed;
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual([status(ALPHA), services], [11, ['execute-workflow', 'entity-grid-data.json']]);
  assert.equal(await page.locator('.notifications .alert').count(), 0);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: on a list with a WorkflowDialog, ShowModal 1 with a Confirmation and all own texts shows the title, question and buttons of the action with their markup; the size, classes and dismiss text of the list's dialog are not drawn
test('on a list with a WorkflowDialog the dialog shows the texts of the action', async (t) => {
  const { page, status, cell } = await openList(t, {
    dialog: GRID_DIALOG,
    extra: {
      ShowModal: 1,
      Confirmation: label('own question <b>bold</b>'),
      WorkflowDialogTitle: label('own title <b>bold</b>'),
      WorkflowDialogPrimaryButtonText: label('own run <b>bold</b>'),
      WorkflowDialogCloseButtonText: label('own close <b>bold</b>'),
    },
  });
  const attributes = await cell(ALPHA)
    .locator('a.workflow-link')
    .evaluate((link) =>
      [...link.attributes].filter(({ name }) => name.startsWith('data-modal')).map((a) => [a.name, a.value]),
    );
  assert.deepEqual(attributes, [
    ['data-modal', '1'],
    ['data-modal-title', 'own title <b>bold</b>'],
    ['data-modal-confirmation', 'own question <b>bold</b>'],
    ['data-modal-primary-action', 'own run <b>bold</b>'],
    ['data-modal-cancel-action', 'own close <b>bold</b>'],
  ]);
  const dialog = await openDialog(page, cell);
  const drawn = (selector) =>
    dialog.locator(selector).evaluate((element) => [element.className, element.innerHTML, element.title]);
  assert.equal(await dialog.locator('.modal-dialog').getAttribute('class'), 'modal-dialog ');
  assert.deepEqual(await drawn('.modal-title'), ['modal-title ', 'own title <b>bold</b>', '']);
  assert.equal(await dialog.locator('.modal-body').innerHTML(), 'own question <b>bold</b>');
  assert.equal(await dialog.locator('.btn-close .visually-hidden').textContent(), 'Close');
  assert.deepEqual(await drawn('button.primary'), [
    'primary btn btn-primary ',
    'own run <b>bold</b>',
    'own run <b>bold</b>',
  ]);
  assert.equal(await dialog.locator('button.primary').getAttribute('aria-label'), 'own run <b>bold</b>');
  assert.deepEqual(await drawn('button.cancel'), ['cancel btn btn-default ', 'own close <b>bold</b>', '']);
  assert.equal(status(ALPHA), 1);
  const answer = page.waitForResponse((response) => response.url().endsWith(EXECUTE));
  await dialog.locator('button.primary').click();
  assert.equal((await answer).status(), 204);
  assert.equal(status(ALPHA), 11);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: on a list with a WorkflowDialog, ShowModal 1 with a title alone shows that title, the button texts of the list's dialog and the platform's question with its tags. After another action was opened and canceled, or run with its primary button and the grid read again, its question is left over, while the title and the buttons are set anew
test('the dialog of the list fills the missing texts, and the question of another action is left over', async (t) => {
  const { page, status, cell } = await openList(t, {
    dialog: GRID_DIALOG,
    actions: [
      runAction({ ShowModal: 1, ...TEXTS }),
      runAction({ ShowModal: 1, WorkflowDialogTitle: label('Second title') }),
    ],
  });
  // The last row: the site has no stylesheet that hides a closed menu, and that of a later row would cover the links.
  const links = cell(BETA).locator('a.workflow-link');
  assert.deepEqual(await dialogData(links.nth(1)), {
    workflowid: WORKFLOW,
    url: EXECUTE,
    modal: '1',
    modalTitle: 'Second title',
    modalConfirmation: '',
    modalPrimaryAction: 'Grid run',
    modalCancelAction: 'Grid close',
  });
  const dialog = page.locator('.modal-run-workflow.show');
  const own = 'Approve "alpha" & more?';
  const first = [0, ['Own title', own, 'Start', 'Not now']];
  const second = [1, ['Second title', own, 'Grid run', 'Grid close']];
  for (const [index, texts, button = 'cancel'] of [
    [1, ['Second title', QUESTION, 'Grid run', 'Grid close']],
    first,
    second,
    [...first, 'primary'],
    second,
  ]) {
    await cell(BETA).locator('button').click();
    await links.nth(index).click();
    await dialog.waitFor();
    assert.deepEqual(await shownTexts(dialog), texts);
    await page.locator(`tr[data-id="${BETA}"]`).evaluate((row) => (row.dataset.drawnBefore = 'true'));
    await dialog.locator(`button.${button}`).click();
    await dialog.waitFor({ state: 'hidden' });
    // The grid is read again after the workflow ran.
    if (button === 'primary') await page.locator(`tr[data-id="${BETA}"]:not([data-drawn-before])`).waitFor();
  }
  assert.equal(status(BETA), 11);
});

// @test-kind security+unproven: a script in the own texts was not tried on a hosted site; Mirage shows the text and its formatting and runs nothing
test('markup in the own title and button texts runs no script', async (t) => {
  const markup = label(
    '<b>Own</b><img src="/none" onerror="globalThis.ran = 1"><i onmouseover="globalThis.ran = 2">text</i>',
  );
  const { page, cell } = await openList(t, {
    dialog: GRID_DIALOG,
    extra: {
      ...TEXTS,
      ShowModal: 1,
      WorkflowDialogTitle: markup,
      WorkflowDialogPrimaryButtonText: markup,
      WorkflowDialogCloseButtonText: markup,
    },
  });
  const dialog = await openDialog(page, cell);
  assert.equal(await dialog.locator('.modal-title b, .modal-footer b').count(), 3);
  assert.equal(await dialog.locator('[onerror], [onmouseover], script').count(), 0);
  await dialog.locator('.modal-title i').hover();
  assert.equal(await page.evaluate(() => globalThis.ran), undefined);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: ShowModal 1 with one dialog text alone opens the dialog too. Without a WorkflowDialog on the list every text is the platform's, the question with its tags as text; for a title alone Cancel sends nothing, the primary button runs the workflow
test('ShowModal 1 with one dialog text alone asks the question of the platform, with its tags', async (t) => {
  for (const name of ['WorkflowDialogPrimaryButtonText', 'WorkflowDialogCloseButtonText']) {
    const { page, cell } = await openList(t, { extra: { ShowModal: 1, [name]: TEXTS[name] } });
    assert.deepEqual(await shownTexts(await openDialog(page, cell)), PLATFORM_TEXTS);
  }
  const { page, status, services, cell } = await openList(t, {
    extra: { ShowModal: 1, WorkflowDialogTitle: TEXTS.WorkflowDialogTitle },
  });
  assert.deepEqual(await dialogData(cell(ALPHA).locator('a.workflow-link')), {
    workflowid: WORKFLOW,
    url: EXECUTE,
    modal: '1',
    modalConfirmation: '',
  });
  services.length = 0;
  const dialog = await openDialog(page, cell);
  assert.deepEqual(await shownTexts(dialog), PLATFORM_TEXTS);
  await dialog.locator('button.cancel').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual([status(ALPHA), services], [1, []]);
  await openDialog(page, cell);
  const answer = page.waitForResponse((response) => response.url().endsWith(EXECUTE));
  await dialog.locator('button.primary').click();
  assert.equal((await answer).status(), 204);
  assert.equal(status(ALPHA), 11);
});

// @test-kind security+unproven: a script in the Confirmation was not tried on a hosted site; Mirage shows the text and its formatting and runs nothing
test('markup in a Confirmation runs no script', async (t) => {
  const Confirmation = label(
    '<b>Sure?</b><script>globalThis.ran = 1</script><img src="/none" onerror="globalThis.ran = 2"><svg onload="globalThis.ran = 3"></svg><i onclick="globalThis.ran = 4">yes</i><a href="javascript:globalThis.ran = 5">more</a>',
  );
  const { page, cell } = await openList(t, { extra: { ...TEXTS, ShowModal: 1, Confirmation } });
  const dialog = await openDialog(page, cell);
  const body = dialog.locator('.modal-body');
  assert.equal(await body.locator('b').textContent(), 'Sure?');
  assert.equal(await body.locator('script, svg, [onerror], [onclick], [href]').count(), 0);
  await body.locator('i').click();
  await body.locator('a').click();
  assert.equal(await page.evaluate(() => globalThis.ran), undefined);
});

// @test-kind unproven: ShowModal 1 with a Confirmation alone on a list with a WorkflowDialog is not recorded; Mirage asks first
test('on a list with a WorkflowDialog, ShowModal 1 with a Confirmation asks before it runs', async (t) => {
  const { page, status, services, cell } = await openList(t, {
    dialog: GRID_DIALOG,
    extra: { ShowModal: 1, Confirmation: TEXTS.Confirmation },
  });
  const dialog = await openDialog(page, cell);
  assert.deepEqual([status(ALPHA), services.includes('execute-workflow')], [1, false]);
  const answer = page.waitForResponse((response) => response.url().endsWith(EXECUTE));
  await dialog.locator('button.primary').click();
  assert.equal((await answer).status(), 204);
  assert.equal(status(ALPHA), 11);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the attribute of the link holds the Confirmation escaped once, and the dialog reads its value as HTML
test('special characters of a Confirmation are escaped in the link and read as HTML in the dialog', async (t) => {
  const { page, cell } = await openList(t, {
    extra: { ...TEXTS, ShowModal: 1, Confirmation: label(`own & " ' < > &amp; end`) },
  });
  const markup = await cell(ALPHA)
    .locator('a.workflow-link')
    .evaluate((link) => link.cloneNode(false).outerHTML);
  // Browsers differ in whether they escape < and > in a serialized attribute; both forms are the same value.
  const attribute = /data-modal-confirmation="([^"]*)"/.exec(markup)[1].replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  assert.equal(attribute, `own &amp; &quot; ' &lt; &gt; &amp;amp; end`);
  const body = (await openDialog(page, cell)).locator('.modal-body');
  assert.equal(await body.innerHTML(), `own &amp; " ' &lt; &gt; &amp; end`);
  assert.equal(await body.textContent(), `own & " ' < > & end`);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: a list whose only action names its workflow in Workflow and has no WorkflowId has no action column; without ButtonLabel the link says Run workflow
test('an action without WorkflowId gives no action column, one without ButtonLabel says Run workflow', async (t) => {
  const Workflow = { Id: WORKFLOW, LogicalName: 'workflow' };
  const none = await openList(t, { actions: [runAction({ WorkflowId: undefined, Workflow })] });
  const headers = await none.page.locator('.view-grid thead th').count();
  assert.equal(await none.cell(ALPHA).count(), 0);
  const { page, cell } = await openList(t, { actions: [runAction({ ButtonLabel: undefined })] });
  assert.equal(await page.locator('.view-grid thead th').count(), headers + 1);
  const link = cell(ALPHA).locator('a.workflow-link');
  assert.deepEqual([await link.textContent(), await link.getAttribute('title')], ['Run workflow', 'Run workflow']);
});
