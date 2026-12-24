// @test-kind contract: the panel and X-ray stay usable while the page shows a modal, designed by Paqvilo; the focus traps are written as Bootstrap 3 (jQuery) and Bootstrap 5 (native) bind theirs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { createFixture } from '../test/fixture.mjs';
import { overlayPanel } from './helpers/overlay-panel.mjs';
import { listenOwnedServer } from './helpers/owned-server.mjs';

const JQUERY = fs.readFileSync(createRequire(import.meta.url).resolve('jquery/dist/jquery.min.js'));
const PAGE = `<!doctype html><title>Invented modals</title>
<style>dialog{transform:translate(20px,10px);filter:blur(0);overflow:hidden}</style>
<script src="/jquery.js"></script>
<input id="outside">
<div id="modal" tabindex="-1"><button id="dismiss">Close</button><input id="field"></div>
<dialog id="first"><form method="dialog"><input id="first-field"><button>OK</button></form></dialog>
<dialog id="second"><input id="second-field"></dialog>
<div id="component"></div>
<script>
  component.attachShadow({ mode: 'open' }).innerHTML = '<dialog><input></dialog>';
  window.clicks = [];
  document.addEventListener('click', (event) => clicks.push(event.target.id || event.target.localName));
  window.traps = {
    jquery() {
      const $element = jQuery('#modal');
      $element.trigger('focus');
      jQuery(document).off('focusin.bs.modal').on('focusin.bs.modal', function (event) {
        if (document !== event.target && $element[0] !== event.target && !$element.has(event.target).length)
          $element.trigger('focus');
      });
    },
    native() {
      modal.focus();
      document.addEventListener('focusin', (event) => {
        if (event.target === document || event.target === modal || modal.contains(event.target)) return;
        dismiss.focus();
      });
    },
  };
</script>`;

async function opened(t) {
  const server = http.createServer((request, response) => {
    if (request.url === '/jquery.js') return response.writeHead(200, { 'content-type': 'text/javascript' }).end(JQUERY);
    response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
  });
  const { origin, page, errors } = await overlayPanel(t, createFixture(), () => listenOwnedServer(t, server));
  await page.goto(`${origin}/`);
  await page.locator('#paqvilo-panel .pill').waitFor();
  const search = page.locator('#paqvilo-panel .search input');
  return {
    page,
    errors,
    search,
    panel: page.locator('#paqvilo-panel .panel'),
    openPanel: () => page.locator('#paqvilo-panel .pill').click(),
    // By the pointer at its place in the window, as a person clicks it: the browser decides what is there.
    clickSearch: async () => {
      const box = await search.boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    },
    where: () =>
      page.evaluate(() => {
        const host = document.getElementById('paqvilo-panel');
        return [
          document.querySelectorAll('#paqvilo-panel').length,
          host?.parentElement.id || host?.parentElement.localName,
        ];
      }),
    value: (id) => page.locator(id).inputValue(),
  };
}

for (const trap of ['jquery', 'native'])
  test(`text typed for the panel stays in the panel while a modal traps focus (${trap})`, async (t) => {
    const { page, search, openPanel, clickSearch, value } = await opened(t);
    await page.evaluate((name) => window.traps[name](), trap);
    await openPanel();
    await clickSearch();
    await page.keyboard.type('a b');
    assert.equal(await search.inputValue(), 'a b');
    assert.equal(await value('#field'), '');
    assert.deepEqual(await page.evaluate(() => window.clicks), [], 'a space does not press a button of the modal');
    // Tab moves on inside the panel; the trap still holds the page's own fields.
    await page.keyboard.press('Shift+Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'paqvilo-panel');
    await page.evaluate(() => window.outside.focus());
    assert.notEqual(await page.evaluate(() => document.activeElement.id), 'outside');
    // Closing the panel gives focus back to the modal it was taken from.
    await page.keyboard.press('Alt+Shift+KeyP');
    assert.ok(['modal', 'dismiss'].includes(await page.evaluate(() => document.activeElement.id)));
    // X-ray in Interact mode has the same trap around it.
    await page.keyboard.press('Alt+Shift+KeyX');
    await page.keyboard.press('Control');
    await page.locator('#paqvilo-xray select').focus();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'paqvilo-xray');
  });

test('the panel follows the page into its topmost modal dialog and back, with focus, text and place', async (t) => {
  const { page, search, panel, errors, openPanel, clickSearch, where, value } = await opened(t);
  await page.evaluate(() => window.first.showModal());
  assert.deepEqual(await where(), [1, 'first']);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'first-field', 'the dialog keeps its focus');
  await openPanel();
  const place = await panel.boundingBox();
  await clickSearch();
  await page.keyboard.type('a');
  // A nested dialog, then back to the first one: typing goes on.
  await page.evaluate(() => window.second.showModal());
  assert.deepEqual(await where(), [1, 'second']);
  await clickSearch();
  await page.keyboard.type('b');
  await page.evaluate(() => window.second.close());
  assert.deepEqual(await where(), [1, 'first']);
  // Closed and shown again in one task, the dialog is painted anew: the panel comes back above it.
  await page.evaluate(() => {
    window.first.style.cssText = 'width:100vw;height:100vh;max-width:none;max-height:none';
    window.first.close();
    window.first.showModal();
  });
  await clickSearch();
  await page.keyboard.press('End');
  await page.keyboard.type('c');
  assert.equal(await search.inputValue(), 'abc');
  assert.deepEqual(await panel.boundingBox(), place, 'a transformed dialog does not move the panel');
  // Escape belongs to the panel: it clears the search, then closes the panel, and the dialog stays.
  await page.keyboard.press('Escape');
  assert.deepEqual([await search.inputValue(), await panel.isVisible()], ['', true]);
  await page.keyboard.press('Escape');
  assert.equal(await panel.isVisible(), false);
  assert.equal(await page.evaluate(() => window.first.open), true);
  assert.deepEqual(await page.evaluate(() => window.clicks), [], 'no click in the panel reached the page');
  assert.equal((await value('#first-field')) + (await value('#second-field')), '');
  // Escape in the page closes the dialog, and the panel is back on the page.
  await page.locator('#first-field').focus();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !window.first.open);
  assert.deepEqual(await where(), [1, 'body']);
  await openPanel();
  assert.equal(await panel.isVisible(), true);
  await page.evaluate(() => window.first.show());
  assert.deepEqual(await where(), [1, 'body'], 'a dialog that is not modal leaves the panel where it is');
  assert.deepEqual(errors, []);
});

test('the panel survives a dialog that the page empties, removes or shows inside a component', async (t) => {
  const { page, search, panel, openPanel, clickSearch, where } = await opened(t);
  await openPanel();
  // A low window scrolls the whole panel.
  await page.setViewportSize({ width: 1280, height: 300 });
  const scrolled = () => panel.evaluate((node) => node.scrollTop);
  await panel.evaluate((node) => node.scrollTo(0, 60));
  assert.equal(await scrolled(), 60);
  await page.evaluate(() => window.second.showModal());
  assert.equal(await scrolled(), 60, 'the move into the dialog keeps the scroll position');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => window.second.replaceChildren('Saved'));
  assert.deepEqual(await where(), [1, 'second']);
  await clickSearch();
  await page.keyboard.type('a');
  await page.evaluate(() => window.second.remove());
  assert.deepEqual(await where(), [1, 'body']);
  await page.keyboard.type('b');
  assert.equal(await search.inputValue(), 'ab', 'typing goes on after the dialog is gone');
  await page.evaluate(() => window.component.shadowRoot.querySelector('dialog').showModal());
  await clickSearch();
  await page.keyboard.type('c');
  assert.equal(await search.inputValue(), 'abc');
  await page.evaluate(() => window.component.remove());
  assert.deepEqual(await where(), [1, 'body']);
  assert.equal(await panel.isVisible(), true);
});

test('X-ray stays when the page empties the dialog it is in', async (t) => {
  const { page } = await opened(t);
  await page.evaluate(() => window.first.showModal());
  await page.keyboard.press('Alt+Shift+KeyX');
  const inside = () =>
    page.waitForFunction(() => document.getElementById('paqvilo-xray')?.parentElement?.id === 'first');
  await inside();
  await page.evaluate(() => window.first.replaceChildren('Saved'));
  await inside();
  assert.equal(await page.evaluate(() => document.getElementById('paqvilo-xray').__px.enabled), true);
});
