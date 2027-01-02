// @test-kind observation: recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each, equal in all four: what the page sends and shows for each of the 25 cases, and the attributes the tooltip script leaves on the text box; the names are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import { signInContext } from '../testing/session.mjs';
import { LIST_FILTER_CASES, LIST_FILTER_ROWS, listFilterFiles } from '../test/support/list-filter-cases.mjs';
import { CONTACT, rowId, ticketSite } from '../test/support/ticket-forms-site.mjs';
import { sharedBrowser } from './shared-browser.mjs';

const browser = sharedBrowser({ headless: true });
const HINT = 'To search on partial text, use the asterisk (*) wildcard character. ';

for (const [version, settings, tooltip] of [
  ['Bootstrap 3', {}, { title: '', 'data-original-title': HINT, 'data-bs-original-title': null, 'aria-label': null }],
  [
    'Bootstrap 5',
    { 'Site/BootstrapV5Enabled': 'true' },
    { title: null, 'data-original-title': null, 'data-bs-original-title': HINT, 'aria-label': HINT },
  ],
])
  test(`the filters of a ${version} list send and show what was recorded`, async (t) => {
    const site = await ticketSite(t, {
      settings,
      liquid: `{% include 'entity_list' key: request.params.list %}`,
      files: listFilterFiles,
      mutate: (initial) => {
        initial.tables.x_ticket = LIST_FILTER_ROWS.map((x_name, index) => ({
          x_ticketid: rowId('d', index + 1),
          x_name,
        }));
      },
    });
    const context = await browser.context(t);
    await signInContext(context, site.app, CONTACT, { roles: ['Member'] });
    const page = await context.newPage();
    const box = page.locator('#entitylist-filters input[type=text][name="0"]');
    const names = page.locator('.view-grid tbody tr td:first-child');
    /** Runs `action` and answers the metaFilter of the request it causes, once the list shows the answer. */
    const sentBy = async (action) => {
      const answered = page.waitForResponse((response) => response.url().includes('/entity-grid-data.json/'));
      await action();
      const response = await answered;
      const { Records: records } = await response.json();
      await page.waitForFunction(
        (count) => document.querySelectorAll('.view-grid tbody tr').length === count,
        records.length,
      );
      return response.request().postDataJSON().metaFilter;
    };
    for (const { list, name, address, type, tick, metaFilter, rows } of LIST_FILTER_CASES)
      await t.test(`${list}: ${name}`, async () => {
        const query = address ? `&mf=${encodeURIComponent(address)}` : '';
        const first = await sentBy(() => page.goto(`${site.app.url}/?list=${list}${query}`));
        assert.equal(first, address ?? null);
        assert.equal(await box.inputValue(), address ? 'Con' : '');
        for (const [attribute, value] of Object.entries(tooltip))
          assert.equal(await box.getAttribute(attribute), value, attribute);
        if (type !== undefined) {
          await box.fill(type);
          if (tick) await page.locator('#entitylist-filters input[type=checkbox][name="0"]').check();
          assert.equal(await sentBy(() => page.locator('.btn-entitylist-filter-submit').click()), metaFilter);
        }
        assert.deepEqual(
          (await names.allTextContents()).map((text) => text.trim()),
          rows,
        );
        if (!rows.length) await page.getByText('There are no records to display.').waitFor();
      });
  });
