// @test-kind observation: recorded 2027-01-01 and 02 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each: a list whose dialog settings are saved with blank texts, and a list without dialog settings; the Delete button itself was not pressed
import assert from 'node:assert/strict';
import test from 'node:test';
import { signInContext } from '../testing/session.mjs';
import { ALL_GLOBAL, ALPHA, BETA, CONTACT, label, workflowLinkSite } from '../test/support/workflow-link-site.mjs';
import { openPortalPage, sharedBrowser } from './shared-browser.mjs';

const shared = sharedBrowser({ headless: true });
const TEXTS = ['Title', 'Body', 'LoadingMessage', 'PrimaryButtonText', 'CloseButtonText', 'DismissButtonSrText'];
const BLANK = Object.fromEntries(
  ['CreateForm', 'EditForm', 'DetailsForm', 'CreateRelatedRecord', 'Delete', 'Error', 'Activate', 'Deactivate'].map(
    (name) => [`${name}Dialog`, Object.fromEntries(TEXTS.map((text) => [text, label('')]))],
  ),
);

async function openList(t, options) {
  const { app } = await workflowLinkSite(t, {
    rules: ALL_GLOBAL,
    actions: [{ Type: 'CrmEntityFormView-DeleteAction' }, { Type: 'DeactivateAction' }],
    ...options,
  });
  const page = await shared.page(t);
  await signInContext(page.context(), app, CONTACT, { roles: ['Member'] });
  const posts = [];
  page.on('request', (request) => {
    if (/\/_services\/(?!entity-grid-data)/.test(request.url()))
      posts.push(new URL(request.url()).pathname.split('/')[2]);
  });
  await openPortalPage(page, `${app.url}/`);
  await page.locator(`tr[data-id="${BETA}"]`).waitFor();
  const click = (link) => page.locator(`tr[data-id="${ALPHA}"] a${link}`).evaluate((anchor) => anchor.click());
  const row = () => app.store.tableRows('contoso_widget').find((item) => item.contoso_widgetid === ALPHA);
  return { page, posts, click, row };
}
/** The title, the body and the buttons of a dialog as the visitor reads them. */
const read = (dialog) =>
  dialog.evaluate((node) => ({
    title: node.querySelector('.modal-title').textContent.trim(),
    body: node.querySelector('.modal-body').innerHTML.trim(),
    buttons: [...node.querySelectorAll('.modal-footer button')].map((button) => button.textContent.trim()),
  }));

// The page of the fixture has no style sheet of Bootstrap 3, so a closed dialog is told by its state.
const isOpen = (dialog) => dialog.evaluate((node) => node.style.display === 'block' || node.matches('.in, .show'));

for (const v5 of [false, true])
  for (const [name, dialogs] of [
    ['blank dialog texts', BLANK],
    ['no dialog settings', {}],
  ])
    test(`Delete asks without a question and Deactivate posts at once: Bootstrap ${v5 ? 5 : 3}, ${name}`, async (t) => {
      const { page, posts, click, row } = await openList(t, { v5, dialogs });
      const expected = { title: 'Delete', body: '', buttons: ['Delete', 'Cancel'] };
      const dialog = page.locator('.modal-delete');
      assert.deepEqual(await read(dialog), expected);
      await click('.delete-link');
      await dialog.locator('.cancel').waitFor({ state: 'visible' });
      assert.equal(await isOpen(dialog), true);
      assert.deepEqual(await read(dialog), expected);
      await dialog.locator('.cancel').click();
      await dialog.waitFor({ state: 'hidden' });
      assert.deepEqual(posts, []);

      const answer = page.waitForResponse((response) => response.url().includes('/_services/action-deactivate/'));
      await click('.deactivate-link');
      assert.equal((await answer).status(), 204);
      assert.equal(await isOpen(page.locator('.modal-deactivate')), false);
      assert.deepEqual(posts, ['action-deactivate']);
      assert.equal(Number(row().statecode), 1);
      const { title, body, buttons } = await read(page.locator('.modal-deactivate'));
      assert.deepEqual([title, body, buttons], ['Deactivate', '', ['Deactivate', 'Cancel']]);
    });

// @test-kind contract: a question that the list or its action has is still asked
test('a question of the DeleteDialog or of the action is shown in the opened dialog', async (t) => {
  const question = label('Remove this widget?');
  const own = { Type: 'CrmEntityFormView-DeleteAction', Confirmation: question };
  for (const options of [{ deleteDialog: { Confirmation: question } }, { actions: [own] }]) {
    const { page, click } = await openList(t, options);
    await click('.delete-link');
    const dialog = page.locator('.modal-delete');
    await dialog.locator('.cancel').waitFor({ state: 'visible' });
    assert.equal((await read(dialog)).body, 'Remove this widget?');
  }
});
