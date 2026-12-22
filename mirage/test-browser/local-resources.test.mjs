// @test-kind contract: Paqvilo's own localResources setting in a real browser: mapped elements load from loopback only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createSimulator } from '../server.mjs';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { profileFixture } from '../test/fixtures/deployment-profiles.mjs';

const PAGE = `<html><head><script src="https://cdn.contoso.test/lib.js" integrity="sha256-AAAA" crossorigin="anonymous"></script></head>
<body><iframe title="Report" src="https://reports.contoso.test/embed?id=7"></iframe>
<script>
  const added = document.createElement('script');
  added.src = 'https://cdn.contoso.test/late.js';
  added.integrity = 'sha256-AAAA';
  document.head.append(added);
  const frame = document.createElement('iframe');
  frame.setAttribute('src', 'https://app.powerbi.com/reportEmbed?reportId=1');
  frame.title = 'Embedded';
  document.body.append(frame);
  const namespaced = document.createElement('iframe');
  namespaced.setAttributeNS(null, 'src', 'https://app.powerbi.com/view?r=1');
  namespaced.title = 'Namespaced';
  document.body.append(namespaced);
</script></body></html>`;

test('mapped scripts and frames work in a confined page without an external request', async (t) => {
  const fixture = await profileFixture(t);
  await fs.writeFile(path.join(fixture.sourceDir, 'web-templates/Main.webtemplate.source.html'), PAGE);
  await fs.writeFile(path.join(fixture.root, 'lib.js'), 'window.lib = "local";');
  await fs.writeFile(path.join(fixture.root, 'late.js'), 'window.late = "local";');
  await fs.writeFile(
    path.join(fixture.root, 'report.html'),
    '<html><body><p id="report"></p><script>document.getElementById("report").textContent = "Local report " + location.search;</script></body></html>',
  );
  const app = await createSimulator({
    sourceDir: fixture.sourceDir,
    projectRoot: fixture.root,
    stateFile: path.join(fixture.root, 'state.json'),
    port: 0,
    watch: false,
    contentPolicyDefaults: { confinePortalPages: true },
    localResources: [
      { url: 'https://cdn.contoso.test/lib.js', file: 'lib.js' },
      { url: 'https://cdn.contoso.test/late.js', file: 'late.js' },
      { url: 'https://reports.contoso.test/embed', file: 'report.html' },
      { standIn: 'report-embed' },
    ],
  });
  fixture.onCleanup(() => app.close());
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const page = await browser.newPage();
  const external = [],
    blocked = [];
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1') return route.continue();
    external.push(url.href);
    return route.abort();
  });
  page.on('console', (message) => {
    if (/Content Security Policy|integrity/i.test(message.text())) blocked.push(message.text());
  });
  await page.goto(app.url + '/');
  await page.waitForFunction(() => globalThis.late === 'local');
  assert.equal(await page.evaluate(() => globalThis.lib), 'local');
  await page.frameLocator('iframe[title="Report"]').getByText('Local report ?id=7').waitFor();
  await page.frameLocator('iframe[title="Embedded"]').getByText('not loaded locally').waitFor();
  await page.frameLocator('iframe[title="Namespaced"]').getByText('not loaded locally').waitFor();
  assert.deepEqual(external, []);
  assert.deepEqual(blocked, []);
});
