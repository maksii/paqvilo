// @test-kind observation: hosted Bootstrap 3 lookup dialog grid captured 2026-12-05 (English site): the numbered pager reads "< 1 2 3 4 5 6 7 8 .. 500 >", its previous and next links show "<" and ">", and adjacent page items sit one inline space apart (same pager styles, about 5px more between items than without whitespace)
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { loopbackServer } from './shared-browser.mjs';

const LAYOUT = [
  {
    Id: 'view-1',
    ViewName: 'Items',
    Configuration: {},
    Columns: [{ LogicalName: 'name', Name: 'Name', Width: 100, WidthAsPercent: 100 }],
    ColumnsTotalWidth: 100,
    Base64SecureConfiguration: 'secure',
    SortExpression: 'name ASC',
  },
];
// A Bootstrap 3 page (no .BootstrapV5. bundle) whose resources carry the English pager texts.
const PAGE = `<!doctype html><html lang="en"><head><title>Grid</title>
<script>window.ResourceManager = { Pagination_Previous_Page: 'Previous page', Pagination_Next_Page: 'Next page' };</script></head><body>
<div id="antiforgerytoken"><input type="hidden" name="__RequestVerificationToken" value="token"></div>
<div class="entity-grid" data-get-url="/grid-data" data-select-mode="None" data-view-layouts='${JSON.stringify(LAYOUT)}'><div class="view-grid"></div><div class="view-empty message"></div><div class="view-loading message"></div><div class="view-pagination"></div></div>
<script src="/grid.js"></script></body></html>`;

test('Bootstrap 3: the numbered grid pager shows < and > with whitespace between its items', async (t) => {
  const script = await fs.readFile(new URL('../lib/entity-grid-compat.js', import.meta.url));
  const { server } = await loopbackServer(t, (req, res) => {
    if (req.url === '/page') return res.end(PAGE);
    if (req.url === '/grid.js') {
      res.setHeader('content-type', 'text/javascript');
      return res.end(script);
    }
    if (req.url === '/grid-data' && req.method === 'POST') {
      req.resume();
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            Records: [
              { Id: 'r1', EntityName: 'item', Attributes: [{ Name: 'name', Value: 'One', DisplayValue: 'One' }] },
            ],
            ItemCount: 25,
            PageNumber: 1,
            PageSize: 10,
            PageCount: 3,
            MoreRecords: true,
          }),
        );
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/page`);
  const list = page.locator('.view-pagination ul.pagination');
  await list.locator('li').first().waitFor();
  assert.deepEqual(await list.locator('li').evaluateAll((items) => items.map((item) => item.textContent)), [
    '<',
    '1',
    '2',
    '3',
    '>',
  ]);
  // The links keep their accessible names from the resources.
  assert.deepEqual(
    [
      await list.locator('a.entity-pager-prev-link').getAttribute('aria-label'),
      await list.locator('a.entity-pager-next-link').getAttribute('aria-label'),
    ],
    ['Previous page', 'Next page'],
  );
  // Adjacent page items are separated by whitespace text.
  assert.equal(
    await list.evaluate((ul) =>
      [...ul.childNodes].every((node, index) =>
        index % 2 ? node.nodeType === Node.TEXT_NODE && /^\s+$/.test(node.textContent) : node.nodeName === 'LI',
      ),
    ),
    true,
  );
  assert.deepEqual(errors, []);
});
