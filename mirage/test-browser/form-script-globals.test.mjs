// @test-kind observation: recorded 2027-01-01 and 2027-01-02 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site: the app bundle (app.bundle, app.BootstrapV5.bundle) defines SubmitModal and postBackOnSubmit with the same code, and crmentityformview.js the image and file helpers
import test from 'node:test';
import assert from 'node:assert/strict';
import { signInContext } from '../testing/session.mjs';
import { sharedBrowser } from './shared-browser.mjs';
import { ticketSite, basicForm, rowId, CONTACT } from '../test/support/ticket-forms-site.mjs';

const FORM = rowId('e', 1);
const NAME = { name: 'x_name', type: 'text', label: 'Name' };
const PHOTO = { name: 'x_photo', type: 'image', dataverseType: 'image', label: 'Photo' };
const DOC = { name: 'x_doc', type: 'file', dataverseType: 'file', label: 'Document' };
const dialogMarkup = (
  dismiss,
) => `<div class="modal fade modal-submit" tabindex="-1" aria-hidden="true"><div class="modal-dialog"><div class="modal-content">
<button type="button" class="form-close" ${dismiss}="modal">x</button><button type="button" class="primary">Yes</button><button type="button" class="cancel" ${dismiss}="modal">No</button>
</div></div></div>`;

const browser = sharedBrowser({ headless: true });

async function open(t, { bootstrap, fields = [NAME], liquid = `{% entityform name: "${FORM}" %}` }) {
  const site = await ticketSite(t, {
    settings: bootstrap === 5 ? { 'Site/BootstrapV5Enabled': 'true' } : {},
    liquid,
    files: { 'edit.basicform.yml': basicForm(FORM, 'edit', 'adx_hideformonsuccess: false') },
    schemas: { [FORM]: { entity: 'x_ticket', mode: 100000001, fields } },
  });
  const page = await browser.page(t);
  await signInContext(page.context(), site.app, CONTACT, { roles: ['Member'] });
  await page.goto(`${site.app.url}/?id=${rowId('d', 1)}`);
  return { site, page };
}

for (const bootstrap of [3, 5]) {
  test(`SubmitModal asks in the page's own dialog before the form is sent (Bootstrap ${bootstrap})`, async (t) => {
    const { site, page } = await open(t, { bootstrap });
    const button = page.locator('.submit-btn');
    const dialog = page.locator('.modal-submit');
    assert.deepEqual(
      await page.evaluate(() => [
        typeof globalThis.SubmitModal,
        globalThis.postBackOnSubmit === globalThis.WebForm_DoPostBackWithOptions,
      ]),
      ['function', true],
    );
    const label = await button.inputValue();
    await button.evaluate(
      (node, html) => {
        // The dialog is a child of the container that holds the button.
        node.closest('.form-custom-actions, div.actions').insertAdjacentHTML('beforeend', html);
      },
      dialogMarkup(bootstrap === 5 ? 'data-bs-dismiss' : 'data-dismiss'),
    );
    const ask = async () => {
      const answer = await button.evaluate((node) => {
        node.disabled = true;
        node.value = 'Processing...';
        return globalThis.SubmitModal();
      });
      assert.equal(answer, false);
      await dialog.locator('.primary').waitFor({ state: 'visible' });
      // Bootstrap 5 takes the attribute away while its dialog is shown.
      assert.equal(await dialog.getAttribute('aria-hidden'), bootstrap === 5 ? null : 'false');
    };
    const restored = async () => {
      assert.equal(await dialog.getAttribute('aria-hidden'), 'true');
      assert.equal(await button.isDisabled(), false);
      assert.equal(await button.inputValue(), label);
    };
    for (const close of ['.cancel', '.form-close']) {
      await ask();
      await dialog.locator(close).click();
      await restored();
    }
    await ask();
    await dialog.locator('.cancel').press('Escape');
    await restored();

    // A page that did not pass its validation opens nothing.
    await page.evaluate(() => (globalThis.Page_IsValid = false));
    assert.equal(await page.evaluate(() => globalThis.SubmitModal()), false);
    assert.equal(await dialog.getAttribute('aria-hidden'), 'true');
    await page.evaluate(() => (globalThis.Page_IsValid = true));

    await page.fill('#x_name', 'Confirmed');
    await ask();
    await Promise.all([page.waitForNavigation(), dialog.locator('.primary').click()]);
    assert.equal(site.rows('x_ticket')[0].x_name, 'Confirmed');
  });

  test(`the image and file helpers change the rendered control (Bootstrap ${bootstrap})`, async (t) => {
    const { page } = await open(t, { bootstrap, fields: [NAME, DOC, PHOTO] });
    const seen = await page.evaluate(() => {
      const w = globalThis;
      const input = document.querySelector('input[type="file"]#x_photo');
      const hidden = document.getElementById('x_photohidden');
      const choose = input.nextElementSibling;
      const made = w.createInputElement('photo', '10', 'Too large', "Over the page's total");
      const result = {
        made: [made.type, made.accept, made.id, made.getAttribute('aria-label')],
        handler: typeof made.onchange,
        message: w.imageSuccessMessage('Done').getAttribute('aria-label'),
      };
      w.renderUploadingMessage(input);
      result.uploading = [hidden.previousElementSibling.textContent, choose.style.display];
      w.renderInlineImage(input, 'x_photo', 'data:image/png;base64,QUJD');
      const inline = document.querySelector('.image-inline');
      result.inline = [hidden.value, inline.querySelector('img').getAttribute('src'), inline.style.display];
      result.noteGone = !hidden.parentElement.textContent.includes('Uploading...');
      w.renderUploadingMessage(input);
      w.renderErrorMessage(input, 'x_photo', '10', 'Too large');
      result.error = [hidden.value, hidden.previousElementSibling.textContent, choose.style.display];
      w.renderSizeLimitVoilatedMessage(document.getElementById('x_doc_input_file'), 'x_doc', 'Empty file');
      result.file = document.getElementById('x_dochidden_filename').previousElementSibling.textContent;
      return result;
    });
    assert.deepEqual(seen, {
      made: ['file', 'image/*', 'photo', 'photo'],
      handler: 'function',
      message: 'Done',
      uploading: ['Uploading...', 'none'],
      inline: ['QUJD', 'data:image/png;base64,QUJD', ''],
      noteGone: true,
      error: ['', 'Too large', ''],
      file: 'Empty file',
    });
  });
}

test('postBackOnSubmit stays null on a form page without a submit button', async (t) => {
  const { page } = await open(t, {
    bootstrap: 3,
    liquid: `{% entityform name: "${FORM}" %}<script>document.querySelector('.submit-btn').classList.remove('submit-btn');</script>`,
  });
  assert.equal(await page.evaluate(() => globalThis.postBackOnSubmit), null);
});
