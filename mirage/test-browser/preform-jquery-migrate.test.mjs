// @test-kind observation: a hosted portal's preform bundle carries jQuery 3.6.2 with jQuery Migrate 3.4.0 (migrateMute),
// so an authored $.ajax(...).success/.error/.complete chain registers callbacks; invented loopback site.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { createSimulator } from '../server.mjs';
import { ownedClose, makeTemporaryDirectory, removeFixtureDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const files = {
  'website.yml':
    'adx_websiteid: widget-site\nadx_name: Widget site\nadx_headerwebtemplateid: header\nadx_footerwebtemplateid: footer',
  'Home.webpage.yml':
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: plain',
  'Plain.pagetemplate.yml':
    'adx_pagetemplateid: plain\nadx_webtemplateid: plaincontent\nadx_usewebsiteheaderandfooter: true',
  'Header.webtemplate.yml': 'adx_webtemplateid: header\nadx_name: Header',
  'Header.webtemplate.source.html': '<header>Widgets</header>',
  'Footer.webtemplate.yml': 'adx_webtemplateid: footer\nadx_name: Footer',
  'Footer.webtemplate.source.html': '<footer>Footer</footer>',
  'PlainContent.webtemplate.yml': 'adx_webtemplateid: plaincontent\nadx_name: Plain content',
  'PlainContent.webtemplate.source.html': `<p id="status">waiting</p>
<script>
document.addEventListener('DOMContentLoaded', function () {
  const seen = [];
  $.ajax({ url: '/no-such-widget-page/', type: 'GET' })
    .success(function () { seen.push('success'); })
    .error(function (xhr) { seen.push('error ' + xhr.status); })
    .complete(function () { seen.push('complete'); document.getElementById('status').textContent = seen.join(','); });
});
</script>`,
};

// The invented site with these sources, opened in a new page that collects uncaught errors.
async function openSite(t, sources) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-preform-migrate-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  await Promise.all(Object.entries(sources).map(([name, source]) => fs.writeFile(path.join(root, name), source)));
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: root,
      watch: false,
      initial: { simulator: { mode: 'local', pageMode: 'local', endpoints: [], externalAssets: false } },
    }),
  );
  const browser = ownedClose(t, await chromium.launch(browserLaunchOptions({ headless: true })));
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(app.url + '/');
  return { page, errors };
}

test('the local preform bundle keeps the jqXHR success, error and complete methods of the native jQuery Migrate', async (t) => {
  const { page, errors } = await openSite(t, files);
  await page.waitForFunction(() => document.getElementById('status')?.textContent !== 'waiting');
  assert.equal(await page.locator('#status').textContent(), 'error 404,complete');
  assert.deepEqual(
    await page.evaluate(() => {
      const request = window.jQuery.ajax({ url: '/', type: 'GET' });
      return [typeof request.success, typeof request.error, typeof request.complete, window.jQuery.migrateMute];
    }),
    ['function', 'function', 'function', true],
  );
  assert.deepEqual(errors, []);
});

// @test-kind observation: a hosted portal (2026-12-04) answered $('#').length 0 and $('a[href=#]') with its links, and
// listed "jQuery( '#' ) is not a valid selector [selector-empty-id]" and "Attribute selector with '#' must be quoted:
// a[href=#] [selector-hash]" in jQuery.migrateWarnings while jQuery.find('#') still threw; invented loopback site.
test('the local preform bundle keeps the selector patches of the native jQuery Migrate', async (t) => {
  const sources = {
    ...files,
    'PlainContent.webtemplate.source.html': `<a href="#" id="top">Top</a>
<script>
document.addEventListener('DOMContentLoaded', function () {
  const lookupId = '';
  $('#' + lookupId).parent().find('.clearlookupfield').hide();
  window.loaded = true;
});
</script>`,
  };
  const { page, errors } = await openSite(t, sources);
  await page.waitForFunction(() => window.loaded === true);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    await page.evaluate(() => {
      let find;
      try {
        window.jQuery.find('#');
        find = 'ok';
      } catch (error) {
        find = error.message;
      }
      return {
        empty: window.$('#').length,
        hash: window.$('a[href=#]').attr('id'),
        find,
        warnings: [...window.jQuery.migrateWarnings].sort(),
      };
    }),
    {
      empty: 0,
      hash: 'top',
      find: 'Syntax error, unrecognized expression: #',
      warnings: [
        "Attribute selector with '#' must be quoted: a[href=#] [selector-hash]",
        "jQuery( '#' ) is not a valid selector [selector-empty-id]",
      ],
    },
  );
});
