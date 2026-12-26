// @test-kind observation: hosted Power Pages capture (2026-12-22, recorded twice, signed-in contact): an untouched form sends no post and lists both required columns in its client summary; with a column's row hidden and its Page_Validators entries removed by page script, the post is refused for the text column only and saved without the lookup, on a basic form and on a multistep form; restated on an invented table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { SUMMARY, requiredColumnsSite } from '../test/support/required-columns-site.mjs';

const TEXT = 'Depot code is a required field.';
const LOOKUP = 'Depot is a required field.';
const ROUTES = { basic: ['/', '#InsertButton'], multistep: ['/steps/', '#NextButton'] };

async function openForm(t, route) {
  const { app, orders } = await requiredColumnsSite(t);
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const page = await browser.newPage();
  const posts = [];
  page.on('response', (response) => {
    if (response.request().method() === 'POST' && response.request().isNavigationRequest())
      posts.push([response.status(), response.headers().location ?? null]);
  });
  await page.goto(app.url + route);
  await page.locator('#x_code').fill('A-1');
  const summary = async () => {
    const box = page.locator('.validation-summary:visible');
    return (await box.count())
      ? (await box.innerText())
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
      : [];
  };
  return { page, posts, orders, summary };
}

/** Page script of a role-dependent form: hides the columns and removes their client validators. */
const hideColumns = (page, columns) =>
  page.evaluate((names) => {
    const removed = [];
    for (const name of names) {
      // A schema without FormXml lays its cells out without a table.
      document.getElementById(name).closest('tr, div').style.display = 'none';
      for (let i = window.Page_Validators.length - 1; i >= 0; i--)
        if (window.Page_Validators[i].id.endsWith(name)) removed.push(window.Page_Validators.splice(i, 1)[0].id);
    }
    return removed.sort();
  }, columns);

for (const [form, [route, button]] of Object.entries(ROUTES)) {
  test(`${form} form: an untouched submit stays in the browser and lists both required columns`, async (t) => {
    const { page, posts, orders, summary } = await openForm(t, route);
    await page.locator(button).click();
    await page.locator('.validation-summary:visible').waitFor();
    assert.deepEqual(await summary(), [SUMMARY, TEXT, LOOKUP]);
    assert.deepEqual(posts, []);
    assert.deepEqual(orders(), []);
  });

  test(`${form} form: with both columns hidden and their validators removed the server lists the text column`, async (t) => {
    const { page, posts, orders, summary } = await openForm(t, route);
    assert.deepEqual(await hideColumns(page, ['x_depotcode', 'x_depot']), [
      'MaximumLengthValidatorx_depotcode',
      'RequiredFieldValidatorx_depot',
      'RequiredFieldValidatorx_depotcode',
    ]);
    await Promise.all([page.waitForNavigation(), page.locator(button).click()]);
    assert.deepEqual(await summary(), [SUMMARY, TEXT]);
    assert.deepEqual(posts, [[200, null]]);
    assert.deepEqual(orders(), []);
  });

  test(`${form} form: with only the lookup hidden and its validator removed the row is saved without it`, async (t) => {
    const { page, posts, orders } = await openForm(t, route);
    await page.locator('#x_depotcode').fill('N-7');
    await hideColumns(page, ['x_depot']);
    await Promise.all([page.waitForNavigation(), page.locator(button).click()]);
    assert.equal(posts.length, 1);
    if (form === 'basic') {
      assert.equal(posts[0][0], 200);
      assert.match(await page.locator('#MessageLabel').innerText(), /Order received/);
    } else {
      assert.equal(posts[0][0], 302);
      assert.match(page.url(), /\?stepid=second&sessionid=/);
    }
    assert.deepEqual(
      orders().map((row) => [row.x_code, row.x_depotcode, row.x_depot ?? null]),
      [['A-1', 'N-7', null]],
    );
  });
}
