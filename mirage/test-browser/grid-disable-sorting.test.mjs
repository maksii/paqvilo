// @test-kind contract: a disableSorting="1" column header is not a sort link by default; with observed.gridDisableSorting ignored a click on it re-queries the grid service with its order and redraws the rows in that order
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { simulatorFixture, parentId } from '../test/fixtures/subgrid.mjs';
import { signInContext } from '../testing/session.mjs';

const sortDisabledName = (state) => {
  const parent = state.simulator.componentSchemas.parent;
  const cell = parent.layout[0].columns[0].sections[0].rows[0].find((entry) => entry.id === 'Children');
  cell.fields[0].sortDisabled = true;
};

async function openGrid(t, observed) {
  const app = await simulatorFixture(t, { edit: sortDisabledName, observed });
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const context = await browser.newContext();
  await signInContext(context, app, 'editor', { roles: ['Editor'] });
  const page = await context.newPage();
  const sorts = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/_services/entity-subgrid-data.json'))
      sorts.push(request.postDataJSON().sortExpression ?? '');
  });
  await page.goto(app.url + '/?id=' + parentId);
  const rows = page.locator('#Children .view-grid tbody tr[data-id]');
  await rows.first().waitFor();
  const header = page.locator('#Children .view-grid thead th').first();
  const names = () => rows.evaluateAll((list) => list.map((row) => row.querySelector('td').textContent.trim()));
  return { page, header, names, sorts };
}

test('by default a disableSorting column header is not a sort link', async (t) => {
  const { header, names } = await openGrid(t, null);
  assert.equal(await header.getAttribute('class'), 'sort-disabled');
  assert.equal(await header.locator('a').count(), 0);
  assert.deepEqual(await names(), ['Pending child', 'Accepted child']);
});

test('with observed gridDisableSorting ignored a header click re-queries the service and reorders the rows', async (t) => {
  const { page, header, names, sorts } = await openGrid(t, {
    gridDisableSorting: 'ignored',
    evidence: 'Invented hosted subgrid sort capture',
  });
  assert.match(await header.getAttribute('class'), /sort-enabled/);
  assert.deepEqual(await names(), ['Pending child', 'Accepted child']);
  const bounds = await header.evaluate((cell) => {
    const grid = cell.closest('.view-grid').getBoundingClientRect();
    const tab = cell.closest('.tab').getBoundingClientRect();
    return { width: grid.width, inViewport: grid.right <= innerWidth, inTab: grid.bottom <= tab.bottom };
  });
  assert.ok(bounds.width > 0 && bounds.inViewport, 'a form section with missing column widths keeps the grid visible');
  assert.ok(bounds.inTab, 'the tab contains its floated columns even without Bootstrap');
  const requested = page.waitForResponse(
    (response) =>
      response.url().includes('/_services/entity-subgrid-data.json') &&
      /^name ASC$/i.test(response.request().postDataJSON().sortExpression ?? ''),
  );
  await header.locator('a').click();
  assert.equal((await requested).status(), 200);
  await page.waitForFunction(
    () => document.querySelector('#Children .view-grid tbody tr[data-id] td')?.textContent.trim() === 'Accepted child',
  );
  assert.deepEqual(await names(), ['Accepted child', 'Pending child']);
  assert.equal(sorts.at(-1), 'name ASC');
});
