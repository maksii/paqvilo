// @test-kind contract: a Bootstrap 5 list's download button starts an Excel export that the browser saves as a workbook file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { sharedBrowser } from './shared-browser.mjs';
import { account, accountListPage } from './account-list-fixture.mjs';

const chrome = sharedBrowser({ headless: true });
const SITE = '7c2b3c4d-1e2f-4a5b-8c6d-7e8f9a0b1c5f';
const CONTACT = 'c3000000-0000-4000-8000-000000000021';
const LIST = '3d000000-0000-4000-8000-000000000021';

// A Bootstrap 5 site with one account list whose toolbar offers the download action (its settings enable it).
async function launch(t) {
  const settings = { ViewActions: [{ Type: 'CrmEntityFormView-DownloadAction' }] };
  const { page, grid, errors, url } = await accountListPage(t, chrome.browser, {
    prefix: 'grid-download-browser-',
    site: SITE,
    contact: CONTACT,
    setting: '5e300000-0000-4000-8000-000000000021',
    files: {
      'Accounts.list.yml': `adx_entitylistid: ${LIST}\nadx_name: Accounts\nadx_entityname: account\nadx_pagesize: 3\nadx_searchenabled: true\nadx_settings: '${JSON.stringify(settings)}'`,
    },
    rows: [account(1), account(2), account(3), account(4)],
    contextOptions: { acceptDownloads: true },
  });
  await page.goto(url);
  return { page, grid, errors };
}

test('a list download button starts an .xlsx download whose file is a ZIP workbook', async (t) => {
  const { page, grid, errors } = await launch(t);
  await grid.locator('tbody tr').first().waitFor();
  const download = page.waitForEvent('download');
  await grid.locator('.entitylist-download').click();
  const file = await download;
  assert.match(file.suggestedFilename(), /\.xlsx$/);
  const saved = await fs.readFile(await file.path());
  // An .xlsx file is a ZIP archive, which starts with the local file header signature "PK".
  assert.equal(saved.subarray(0, 2).toString('latin1'), 'PK');
  assert.deepEqual(errors, []);
});
