import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { accountListAccess, signedInSimulatorPage } from './shared-browser.mjs';

const require = createRequire(import.meta.url);

export const account = (index, extra = {}) => ({
  accountid: `a3000000-0000-4000-8000-0000000000${String(index).padStart(2, '0')}`,
  name: `Account ${index}`,
  ...extra,
});

/** A fresh Bootstrap 5 account list. Callers attach any grid listeners before navigating to the home page. */
export async function accountListPage(
  t,
  browser,
  { prefix, site, contact, setting, files, rows, access, contextOptions },
) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), prefix));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const source = {
    'website.yml': `adx_websiteid: ${site}\nadx_name: Accounts`,
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: list',
    'ListPage.pagetemplate.yml': 'adx_pagetemplateid: list\nadx_webtemplateid: listcontent',
    'ListContent.webtemplate.yml': 'adx_webtemplateid: listcontent\nadx_name: List content',
    'ListContent.webtemplate.source.html': `<script src="/jquery.min.js"></script><script src="/resource/powerappsportal/dist/app.BootstrapV5.bundle.js"></script>{% include 'entity_list' key: 'Accounts' %}`,
    'jquery.min.js.webfile.yml':
      'adx_webfileid: jquery\nadx_name: jquery.min.js\nadx_partialurl: jquery.min.js\nadx_parentpageid: home\nfilename: jquery.min.js',
    'sitesetting.yml': `- adx_sitesettingid: ${setting}\n  adx_name: Site/BootstrapV5Enabled\n  adx_value: "true"`,
    ...files,
  };
  for (const [name, body] of Object.entries(source)) await fs.writeFile(path.join(dir, name), body);
  await fs.copyFile(
    path.join(path.dirname(require.resolve('jquery/package.json')), 'dist', 'jquery.min.js'),
    path.join(dir, 'jquery.min.js'),
  );
  const initial = {
    version: 1,
    mappings: { account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' } },
    tables: { contact: [{ contactid: contact, fullname: 'Grace' }], account: rows },
    ...accountListAccess(contact, access),
  };
  const { app, page, errors } = await signedInSimulatorPage(t, browser, { dir, initial, contact, contextOptions });
  await page.route('**/*', (route) => (route.request().url().startsWith(app.url) ? route.continue() : route.abort()));
  return { app, page, errors, grid: page.locator('.entity-grid'), url: `${app.url}/` };
}
