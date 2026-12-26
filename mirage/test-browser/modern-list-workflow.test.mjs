// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs each, by a signed-in contact: a modern list runs the real-time workflow of an action with WorkflowId, shows its message bar and asks its data again. Read alone in Global scope is enough, a row that the criterion does not find has the action disabled, and ShowModal 1 with a Confirmation and all texts asks with fixed texts and shows the tags of the Confirmation
import assert from 'node:assert/strict';
import test from 'node:test';
import { signInContext } from '../testing/session.mjs';
import {
  ALL_GLOBAL,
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
import { sharedBrowser } from './shared-browser.mjs';

const shared = sharedBrowser({ headless: true });
const EXECUTE = `/_services/execute-workflow/${SITE}`;
const BODY = `{"entity":{"Id":"${ALPHA}","LogicalName":"contoso_widget"},"workflow":{"Id":"${WORKFLOW}","LogicalName":"workflow"}}`;
const TEXTS = {
  ShowModal: 1,
  Confirmation: label('own question <b>bold</b>'),
  WorkflowDialogTitle: label('Own title'),
  WorkflowDialogPrimaryButtonText: label('Start'),
  WorkflowDialogCloseButtonText: label('Not now'),
};

async function openList(t, options) {
  const { app, status } = await workflowLinkSite(t, {
    liquid: "{% include 'entity_list' key: 'Widgets' isModern: 'true' %}",
    ...options,
  });
  const page = await shared.page(t);
  await signInContext(page.context(), app, CONTACT, { roles: ['Member'] });
  const requests = [];
  page.on('request', (request) => {
    if (request.url().endsWith(EXECUTE)) requests.push(request);
  });
  await page.goto(`${app.url}/`);
  const list = page.locator('[data-pp-modern-list]');
  await list.locator(`tr[data-id="${BETA}"]`).waitFor();
  const action = (row) => list.locator(`tr[data-id="${row}"] [data-action-type="7"]`);
  const pressAndRun = async (control) => {
    const answer = page.waitForResponse((response) => response.url().endsWith(EXECUTE));
    const refreshed = page.waitForResponse((response) => response.url().includes('/entity-grid-data.json/'));
    await control.click();
    assert.equal((await answer).status(), 204);
    await refreshed;
    await list.locator('div.ms-MessageBar--success').waitFor();
    assert.equal(await list.locator('.ms-MessageBar').textContent(), 'Workflow Initiated Successfully');
    assert.deepEqual([requests.length, requests[0].postData(), status(ALPHA)], [1, BODY, 11]);
  };
  return { app, page, list, status, requests, action, pressAndRun };
}

test('a reader runs the workflow at once', async (t) => {
  const { requests, action, pressAndRun, list } = await openList(t);
  assert.equal(await action(ALPHA).textContent(), 'Approve');
  await pressAndRun(action(ALPHA));
  const headers = await requests[0].allHeaders();
  assert.deepEqual(
    [headers.accept, headers['content-type'], headers['x-requested-with']],
    ['application/json, text/plain, */*', 'application/json', 'XMLHttpRequest'],
  );
  assert.ok(headers.__requestverificationtoken);
  assert.equal(await list.locator('dialog.ms-Dialog-main').count(), 0);
});

test('a row that the criterion does not find has the action disabled', async (t) => {
  const { action, pressAndRun } = await openList(t, {
    actions: [runAction({ FilterCriteria: ALPHA_ONLY })],
    rules: ALL_GLOBAL,
  });
  assert.deepEqual([await action(ALPHA).isDisabled(), await action(BETA).isDisabled()], [false, true]);
  await pressAndRun(action(ALPHA));
});

test('ShowModal 1 with a question and all texts asks with the texts of the platform', async (t) => {
  const { list, status, requests, action, pressAndRun } = await openList(t, {
    actions: [runAction(TEXTS)],
    rules: ALL_GLOBAL,
  });
  const dialog = list.locator('dialog.ms-Dialog-main');
  await action(ALPHA).click();
  await dialog.waitFor();
  assert.deepEqual(await dialog.locator('h2, p, button').allTextContents(), [
    'Workflow',
    '×',
    'own question <b>bold</b>',
    'Confirm',
    'Cancel',
  ]);
  assert.equal(await dialog.locator('button').first().getAttribute('aria-label'), 'Close');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual([requests.length, status(ALPHA)], [0, 1]);
  await action(ALPHA).click();
  await pressAndRun(dialog.getByRole('button', { name: 'Confirm' }));
});

// @test-kind unproven: only the action without WorkflowId was recorded, which draws no menu; the other settings were not tried on a hosted site, and Mirage leaves the action out
test('an action without WorkflowId, or with settings that are not recorded, is absent', async (t) => {
  const { ShowModal, Confirmation, WorkflowDialogTitle } = TEXTS;
  for (const [options, finding] of [
    [{ actions: [runAction({ WorkflowId: undefined, Workflow: { Id: WORKFLOW } })] }, 'LIST_WORKFLOW_ID_MISSING'],
    [{ actions: [runAction({ ShowModal, Confirmation })] }, 'MODERN_LIST_FEATURES_UNSERVED'],
    [{ actions: [runAction({ WorkflowDialogTitle })] }, 'MODERN_LIST_FEATURES_UNSERVED'],
    [{ actions: [runAction()], dialog: { Title: label('Grid title') } }, 'MODERN_LIST_FEATURES_UNSERVED'],
  ]) {
    const { app, list } = await openList(t, options);
    assert.equal(await list.locator('[data-action-type], .pp-modern-list-row-actions').count(), 0);
    assert.ok(
      app.state().diagnostics.some((entry) => entry.code === finding),
      finding,
    );
  }
});
