// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, by a signed-in contact with all rights in Global scope: the workflow link of a subgrid on a basic edit form (Bootstrap 5) sends the request of a list's link, without a reload or a message. ShowModal 1 with a Confirmation and all texts opens a dialog of its own, which shows only the Confirmation, with its markup
import assert from 'node:assert/strict';
import test from 'node:test';
import { signInContext } from '../testing/session.mjs';
import {
  ALPHA,
  CONTACT,
  FIRM,
  GLOBAL_READ,
  ALL_GLOBAL,
  SITE,
  WORKFLOW,
  firmFormSite,
  label,
  runAction,
} from '../test/support/workflow-link-site.mjs';
import { openPortalPage, sharedBrowser } from './shared-browser.mjs';

const shared = sharedBrowser({ headless: true });
const EXECUTE = `/_services/execute-workflow/${SITE}`;

async function openForm(t, options) {
  const { app, status } = await firmFormSite(t, options);
  const page = await shared.page(t);
  await signInContext(page.context(), app, CONTACT, { roles: ['Member'] });
  const requests = [];
  page.on('request', (request) => {
    if (request.url().endsWith(EXECUTE)) requests.push(request.postData());
  });
  await openPortalPage(page, `${app.url}/?id=${FIRM}`);
  const row = page.locator(`tr[data-id="${ALPHA}"]`);
  await row.waitFor();
  await page.evaluate(() => (globalThis.samePage = true));
  return { page, status, requests, row, link: row.locator('a.workflow-link') };
}
/** Presses a control that runs the workflow, and waits for the answer and the new rows. */
async function pressAndRun(page, control) {
  const answer = page.waitForResponse((response) => response.url().endsWith(EXECUTE));
  const refreshed = page.waitForResponse((response) => response.url().includes('/entity-subgrid-data.json/'));
  await control.click();
  assert.equal((await answer).status(), 204);
  await refreshed;
  assert.equal(await page.evaluate(() => globalThis.samePage), true);
  assert.equal(await page.locator('.notifications .alert').count(), 0);
}
const BODY = `{"workflow":{"LogicalName":"workflow","Id":"${WORKFLOW}"},"entity":{"LogicalName":"contoso_widget","Id":"${ALPHA}"}}`;

test('the workflow link of a subgrid runs at once', async (t) => {
  const { page, status, requests, row, link } = await openForm(t, { actions: [runAction()] });
  assert.deepEqual(await link.evaluate((element) => ({ ...element.dataset })), { workflowid: WORKFLOW, url: EXECUTE });
  await row.locator('button').click();
  await pressAndRun(page, link);
  assert.deepEqual(requests, [BODY]);
  assert.equal(status(ALPHA), 11);
  assert.equal(await page.locator('.modal.show').count(), 0);
});

test('ShowModal 1 with a question and all texts opens the dialog of the subgrid', async (t) => {
  const { page, status, requests, row, link } = await openForm(t, {
    actions: [
      runAction({
        ShowModal: 1,
        Confirmation: label('Approve <b>now</b>?'),
        WorkflowDialogTitle: label('Own title'),
        WorkflowDialogPrimaryButtonText: label('Start'),
        WorkflowDialogCloseButtonText: label('Not now'),
      }),
    ],
  });
  assert.deepEqual(await link.evaluate((element) => ({ ...element.dataset })), {
    workflowid: WORKFLOW,
    url: EXECUTE,
    modal: '1',
    modalConfirmation: 'Approve <b>now</b>?',
  });
  const dialog = page.locator('section.modal-run-workflow.show');
  const open = async () => {
    await row.locator('button').click();
    await link.click();
    await dialog.waitFor();
  };
  await open();
  assert.equal(await dialog.getAttribute('aria-label'), 'Run workflow');
  assert.equal(await dialog.locator('h1.modal-title').textContent(), 'Run workflow');
  assert.equal(await dialog.locator('.modal-body').innerHTML(), 'Approve <b>now</b>?');
  assert.deepEqual(
    await dialog
      .locator('.modal-footer button')
      .evaluateAll((buttons) =>
        buttons.map((button) => [
          button.textContent,
          button.className,
          ...['aria-label', 'tabindex', 'title', 'type'].map((name) => button.getAttribute(name)),
        ]),
      ),
    [
      ['Proceed', 'primary btn btn-primary', 'Proceed', '0', 'Proceed', 'button'],
      ['Cancel', 'cancel btn btn-default', 'Cancel', '0', 'Cancel', 'button'],
    ],
  );
  await dialog.locator('button.cancel').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual([requests.length, status(ALPHA)], [0, 1]);
  await open();
  await pressAndRun(page, dialog.locator('button.primary'));
  assert.deepEqual(requests, [BODY]);
  assert.equal(status(ALPHA), 11);
});

// @test-kind security+unproven: Read without Write was not tried on the subgrid of a hosted site; Mirage draws no link
test('a reader has no workflow link in a subgrid', async (t) => {
  const { row, link } = await openForm(t, { actions: [runAction()], rules: [GLOBAL_READ, ALL_GLOBAL[1]] });
  assert.equal(await row.count(), 1);
  assert.equal(await link.count(), 0);
});
