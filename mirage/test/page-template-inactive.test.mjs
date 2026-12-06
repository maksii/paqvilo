// @test-kind observation: hosted Power Pages capture (2026-12-05, one site, four pages, signed in and anonymous): a published page whose page template is inactive (statecode 1) answers the site's 404 page
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

async function portalSource(t, templateState) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'page-template-inactive-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Test',
    'web-pages/home/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: main',
    'web-pages/notfound/NotFound.webpage.yml':
      'adx_webpageid: notfound\nadx_name: Page Not Found\nadx_parentpageid: home\nadx_partialurl: page-not-found\nadx_pagetemplateid: main\nadx_copy: MISSINGPAGE',
    'web-pages/fetch-a/FetchA.webpage.yml':
      'adx_webpageid: fetcha\nadx_name: Fetch A\nadx_parentpageid: home\nadx_partialurl: fetch-a\nadx_pagetemplateid: t',
    'page-templates/Main.pagetemplate.yml':
      'adx_pagetemplateid: main\nadx_name: Main\nadx_webtemplateid: content\nadx_usewebsiteheaderandfooter: true',
    'page-templates/T.pagetemplate.yml': `adx_pagetemplateid: t\nadx_name: T\nadx_webtemplateid: alive\nadx_usewebsiteheaderandfooter: true\n${templateState}`,
    'web-templates/content/Content.webtemplate.yml': 'adx_webtemplateid: content\nadx_name: Content',
    'web-templates/content/Content.webtemplate.source.html': '<main>{{ page.adx_copy }}</main>',
    'web-templates/alive/Alive.webtemplate.yml': 'adx_webtemplateid: alive\nadx_name: Alive',
    'web-templates/alive/Alive.webtemplate.source.html': '<main>ALIVE</main>',
    'sitemarker.yml': '- adx_sitemarkerid: m1\n  adx_name: Page Not Found\n  adx_pageid: notfound',
  };
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  }
  return root;
}

async function start(t, templateState) {
  const root = await portalSource(t, templateState);
  const app = await createSimulator({
    sourceDir: root,
    stateFile: path.join(root, 'state.json'),
    watch: false,
    initial: { settings: { permissionMode: 'permissive' }, simulator: { identity: { id: null, roles: [] } } },
  });
  ownedFixture(t).add(() => app.close());
  return app;
}

test('a published page whose page template is inactive answers the site 404 page', async (t) => {
  const app = await start(t, 'statecode: 1\nstatuscode: 2');
  const response = await fetch(new URL('/fetch-a/', app.url));
  const body = await response.text();
  assert.equal(response.status, 404);
  assert.equal(body.includes('ALIVE'), false);
  assert.match(body, /MISSINGPAGE/);
  const diagnostic = app.portal.diagnostics.find((row) => row.code === 'PAGE_TEMPLATE_INACTIVE');
  assert.equal(diagnostic?.pageId, 'fetcha');
  assert.equal(diagnostic?.pageTemplateId, 't');
  assert.equal(diagnostic?.pageTemplate, 'T');
});

test('the same page with an active page template renders its web template', async (t) => {
  const app = await start(t, 'statecode: 0\nstatuscode: 1');
  const response = await fetch(new URL('/fetch-a/', app.url));
  assert.equal(response.status, 200);
  assert.match(await response.text(), /ALIVE/);
  assert.equal(
    app.portal.diagnostics.some((row) => row.code === 'PAGE_TEMPLATE_INACTIVE'),
    false,
  );
});
