// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs with the same page after an insert form was saved: the success message is announced (aria-live, aria-atomic) once the page has loaded, and the form is gone. The hosted form script sets both attributes on load.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const SITE = {
  'website.yml': 'adx_websiteid: contoso\nadx_name: Contoso',
  'Home.webpage.yml':
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: template',
  'Main.pagetemplate.yml': 'adx_pagetemplateid: template\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: true',
  'Bootstrap.sitesetting.yml': 'adx_sitesettingid: bootstrap\nadx_name: Site/BootstrapV5Enabled\nadx_value: true',
  'Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
  'Main.webtemplate.source.html':
    '<!doctype html><html><body><form id="liquid_form">{% entityform name: "Leaf" %}</form></body></html>',
  'Leaf.basicform.yml':
    'adx_entityformid: leaf\nadx_name: Leaf\nadx_mode: 100000000\nadx_successmessage: Leaf saved\nadx_hideformonsuccess: true',
};

for (const transport of ['postback', 'json'])
  test(`the success message of a saved insert form is announced (${transport} transport)`, async (t) => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'form-success-announcement-'));
    for (const [name, source] of Object.entries(SITE)) await fs.writeFile(path.join(root, name), source);
    const app = await createSimulator({
      sourceDir: root,
      watch: false,
      initial: {
        mappings: {
          x_leaf: { entitySet: 'x_leafs', idColumn: 'x_leafid', fields: { x_name: { dataverseType: 'nvarchar' } } },
        },
        tables: { x_leaf: [] },
        settings: { permissionMode: 'permissive' },
        simulator: {
          mode: 'local',
          pageMode: 'local',
          identity: { roles: [] },
          live: {},
          endpoints: [],
          observed: { nativeFormTransport: transport, evidence: 'Invented loopback browser transport' },
          componentSchemas: { leaf: { entity: 'x_leaf', fields: [{ name: 'x_name', label: 'Name', type: 'text' }] } },
        },
      },
    });
    const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
    ownedFixture(t).add(async () => {
      await browser.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    });
    const page = await browser.newPage();
    const posts = [];
    page.on('request', (request) => request.method() === 'POST' && posts.push(new URL(request.url()).pathname));
    await page.goto(app.url);
    await page.locator('#x_name').fill('Leaf 1');
    await page.locator('#InsertButton').click();
    const label = page.locator('#MessagePanel > #MessageLabel[aria-live]');
    await label.waitFor();
    assert.equal(await label.innerText(), 'Leaf saved');
    assert.equal(await label.getAttribute('aria-live'), 'polite');
    assert.equal(await label.getAttribute('aria-atomic'), 'true');
    const panel = page.locator('#MessagePanel');
    assert.equal(await panel.getAttribute('class'), 'message alert success alert alert-success');
    assert.equal(await panel.getAttribute('role'), 'alert');
    assert.equal(await page.locator('#InsertButton').isVisible(), false);
    assert.deepEqual(posts, [transport === 'json' ? '/__sim/forms/entityform/leaf/submit' : '/']);
    assert.equal(app.store.state.tables.x_leaf.length, 1);
  });
