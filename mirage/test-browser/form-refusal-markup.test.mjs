// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two passes each with Bootstrap 3 and with Bootstrap 5, an insert and an edit form, signed-in contact: a clicked save with an empty required column posts nothing and shows the same validation summary in both versions, with the attributes that the form script adds.
// The table, the texts and the plug-in rule are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { REFUSAL, refusedFormSite } from '../test/support/refused-form-site.mjs';

const SUMMARY_CLASS = 'validation-summary alert alert-error alert-danger alert-block';
const HEADER = 'The form could not be submitted for the following reasons:';

async function openForm(t, options) {
  const { app, route, button, titles } = await refusedFormSite(t, options);
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const page = await browser.newPage();
  const posts = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && (request.isNavigationRequest() || request.url().includes('/forms/')))
      posts.push(request.url());
  });
  await page.goto(app.url + route);
  return { page, posts, titles, save: page.locator(`#${button}`) };
}

/** The attributes and the entries of the summary the page shows. */
const shownSummary = (page) =>
  page.locator('.validation-summary').evaluate((summary) => {
    const pick = (node, names) =>
      Object.fromEntries(
        names.filter((name) => node.hasAttribute(name)).map((name) => [name, node.getAttribute(name)]),
      );
    const [header, list] = summary.children;
    return {
      ...pick(summary, ['class', 'role', 'aria-live', 'aria-atomic']),
      header: { tag: header.localName, ...pick(header, ['class', 'role']), text: header.textContent.trim() },
      list: { tag: list.localName, ...pick(list, ['role']) },
      items: [...list.children].map((item) => ({
        ...pick(item, ['role']),
        href: item.querySelector('a').getAttribute('href'),
        text: item.textContent,
      })),
    };
  });

for (const bootstrap of [3, 5])
  for (const edit of [false, true])
    test(`Bootstrap ${bootstrap}, ${edit ? 'edit' : 'insert'} form: a clicked save without the required column`, async (t) => {
      const { page, posts, titles, save } = await openForm(t, { bootstrap, edit });
      await page.locator('#title').fill('');
      // The marker of the empty field moves the button of this bare page: leave the field before the click.
      await page.locator('#title').blur();
      await save.click();
      await page.locator('.validation-summary:visible').waitFor();
      assert.deepEqual(await shownSummary(page), {
        class: SUMMARY_CLASS,
        role: 'alert',
        'aria-live': 'assertive',
        'aria-atomic': 'true',
        header: { tag: 'h2', class: 'validation-header', role: 'presentation', text: HEADER },
        list: { tag: 'ul', role: 'list' },
        items: [{ role: 'listitem', href: '#title_label', text: 'Title is a required field. ' }],
      });
      assert.deepEqual(posts, []);
      assert.deepEqual(titles(), ['Stored title']);
    });

for (const bootstrap of [3, 5]) {
  // @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the summary of a refused save as the loaded page holds it. The answer itself has role="alert" and no other attribute (test/form-refusal-markup.test.mjs); the page script changes it on load.
  test(`Bootstrap ${bootstrap}: the summary of a refused post once its page has loaded`, async (t) => {
    const { page } = await openForm(t, { bootstrap });
    await page.evaluate(() => window.Page_Validators.splice(0));
    await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.locator('#InsertButton').click()]);
    const summary = page.locator('.validation-summary[tabindex="0"]');
    await summary.waitFor();
    assert.equal(await summary.getAttribute('role'), null);
    assert.equal(await summary.locator('h2').getAttribute('role'), 'none');
    assert.equal(await summary.locator('ul').getAttribute('role'), 'presentation');
  });

  // @test-kind unproven: the close button of the panel is recorded for a refused post only; that the panel of the local JSON transport has the same one, and that a click on it closes the panel, is not recorded
  for (const transport of ['postback', 'json'])
    test(`Bootstrap ${bootstrap}: the panel of a refused save has the close button of the version (${transport} transport)`, async (t) => {
      const { page, titles } = await openForm(t, {
        bootstrap,
        observed: { nativeFormTransport: transport, evidence: 'Invented loopback browser transport' },
      });
      await page.locator('#title').fill('ab');
      await page.locator('#InsertButton').click();
      const panel = page.locator('#MessagePanel');
      await panel.locator('p.text-danger').waitFor();
      assert.equal((await panel.innerText()).trim(), REFUSAL);
      const close = panel.locator('input#btnCloseMessage');
      assert.equal(await close.getAttribute('class'), bootstrap === 5 ? 'btn-close' : 'close');
      assert.equal(await close.getAttribute(bootstrap === 5 ? 'data-bs-dismiss' : 'data-dismiss'), 'alert');
      assert.deepEqual(titles(), ['Stored title']);
    });
}
