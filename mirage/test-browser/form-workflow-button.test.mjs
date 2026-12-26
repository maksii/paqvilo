// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, by a signed-in contact with all rights in Global scope: the workflow button of a basic edit form (Bootstrap 5) sends the request of a list's link and loads the page again once, without a message. ShowModal 1 with a Confirmation and all texts asks the Confirmation first, with its markup
import assert from 'node:assert/strict';
import test from 'node:test';
import { signInContext } from '../testing/session.mjs';
import {
  ALPHA,
  CONTACT,
  SITE,
  WORKFLOW,
  formAction,
  label,
  widgetFormSite,
} from '../test/support/workflow-link-site.mjs';
import { openPortalPage, sharedBrowser } from './shared-browser.mjs';

const shared = sharedBrowser({ headless: true });
const EXECUTE = `/_services/execute-workflow/${SITE}`;
const BODY = `{"workflow":{"LogicalName":"workflow","Id":"${WORKFLOW}"},"entity":{"LogicalName":"contoso_widget","Id":"${ALPHA}"}}`;

async function openForm(t, action) {
  const { app, status } = await widgetFormSite(t, { actions: [action] });
  const page = await shared.page(t);
  await signInContext(page.context(), app, CONTACT, { roles: ['Member'] });
  const requests = [];
  page.on('request', (request) => {
    if (request.url().endsWith(EXECUTE)) requests.push(request.postData());
  });
  const address = `${app.url}/?id=${ALPHA}`;
  await openPortalPage(page, address);
  let loads = 0;
  page.on('load', () => (loads += 1));
  /** Presses a control that runs the workflow, and waits for the answer and the new page. */
  const pressAndRun = async (control) => {
    const answer = page.waitForResponse((response) => response.url().endsWith(EXECUTE));
    const loaded = page.waitForEvent('load');
    await control.click();
    assert.equal((await answer).status(), 204);
    await loaded;
    assert.deepEqual([requests, status(ALPHA), loads, page.url()], [[BODY], 11, 1, address]);
    assert.equal(await page.locator('.notifications .alert, .modal.show').count(), 0);
  };
  return { page, status, requests, pressAndRun, button: page.locator('button.workflow-link') };
}

test('the button runs the workflow at once and loads the page again', async (t) => {
  const { button, pressAndRun } = await openForm(t, formAction());
  await pressAndRun(button);
});

test('ShowModal 1 with a question and all texts asks the question first', async (t) => {
  const { page, status, requests, button, pressAndRun } = await openForm(
    t,
    formAction({
      ShowModal: 1,
      Confirmation: label('Approve <b>now</b>?<img src="/none" onerror="globalThis.ran = 1">'),
      WorkflowDialogTitle: label('Own title'),
      WorkflowDialogPrimaryButtonText: label('Start'),
      WorkflowDialogCloseButtonText: label('Not now'),
    }),
  );
  const dialog = page.locator('section.modal-run-workflow.show');
  await button.click();
  await dialog.waitFor();
  assert.equal(await dialog.locator('h1.modal-title').textContent(), 'Run workflow');
  assert.equal(await dialog.locator('.modal-body').textContent(), 'Approve now?');
  assert.equal(await dialog.locator('.modal-body b').textContent(), 'now');
  // A script in the question is not recorded; Mirage never runs one.
  assert.equal(await dialog.locator('[onerror]').count(), 0);
  assert.equal(await page.evaluate(() => globalThis.ran), undefined);
  assert.deepEqual(await dialog.locator('.modal-footer button').allTextContents(), ['Proceed', 'Cancel']);
  await dialog.locator('button.cancel').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual([requests.length, status(ALPHA)], [0, 1]);
  await button.click();
  await dialog.waitFor();
  await pressAndRun(dialog.locator('button.primary'));
});
