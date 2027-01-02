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

// Each way to insert markup gets a frame or a script of its own, named after it.
const INSERTING = `<html><head></head><body><div id="host"></div><table><tbody id="rows"></tbody></table><div id="old"></div>
<template id="stored"><iframe title="template" src="https://reports.contoso.test/embed?id=template"></iframe></template>
<script>document.write('<script src="https://cdn.contoso.test/', 'lib.js?by=write" integrity="sha256-AAAA"><\\/script>');</script>
<script>
  const frame = (name) => '<iframe title="' + name + '" src="https://reports.contoso.test/embed?id=' + name + '&amp;x=1"></iframe>';
  const script = (name) => "<script defer SRC = 'https://cdn.contoso.test/lib.js?by=" + name + "' integrity=sha256-AAAA><" + "/script>";
  const host = document.getElementById('host');
  const add = (name) => host.appendChild(Object.assign(document.createElement('div'), { id: 'in-' + name }));
  document.writeln(frame('writeln'));
  add('innerHTML').innerHTML = frame('innerHTML') + '<link rel="stylesheet" integrity="sha256-AAAA" href="//cdn.contoso.test/site.css">';
  add('trusted').innerHTML = trustedTypes.createPolicy('page', { createHTML: (text) => text }).createHTML(frame('trusted'));
  document.getElementById('rows').innerHTML = '<tr><td>' + frame('row') + '</td></tr>';
  document.getElementById('old').outerHTML = frame('outerHTML');
  add('adjacent').insertAdjacentHTML('beforeend', frame('adjacent'));
  add('unsafe').setHTMLUnsafe(frame('unsafe'));
  add('shadow').attachShadow({ mode: 'open' }).innerHTML = frame('shadow');
  add('fragment').append(document.createRange().createContextualFragment(frame('fragment') + script('fragment')));
  const parsed = (name) => new DOMParser().parseFromString(frame(name), 'text/html').body.firstChild;
  add('parsed').append(parsed('parsed'));
  add('imported').appendChild(document.importNode(parsed('imported'), true));
  add('sibling').after(parsed('sibling'));
  add('template').append(document.getElementById('stored').content.cloneNode(true));
  add('missing').innerHTML = '<iframe title="missing" src="https://reports.contoso.test/absent?key=invented"></iframe>';
  // Everything else stays as it is written.
  const others = '<!-- ' + frame('comment') + ' --><textarea>' + frame('text') + '</textarea>' +
    '<p data-markup=\\'' + frame('attribute') + '\\' class=a  id=kept>&copy; <b>x</p>' +
    '<iframe title="other" loading="lazy" name="https://reports.contoso.test/embed"></iframe>';
  const inert = document.implementation.createHTMLDocument('').createElement('div');
  inert.innerHTML = others;
  add('others').innerHTML = others + frame('last');
  window.kept = document.getElementById('in-others').innerHTML.startsWith(inert.innerHTML);
  const area = add('area').appendChild(document.createElement('textarea'));
  area.innerHTML = frame('area');
  window.area = area.value;
  window.inspected = parsed('inspected').getAttribute('src');
</script></body></html>`;

test('markup that a page script inserts loads the local files, and other markup stays as it is', async (t) => {
  const fixture = await profileFixture(t);
  await fs.writeFile(path.join(fixture.sourceDir, 'web-templates/Main.webtemplate.source.html'), INSERTING);
  await fs.writeFile(
    path.join(fixture.root, 'lib.js'),
    'window.loaded = [...(window.loaded ?? []), new URL(document.currentScript.src).searchParams.get("by")];',
  );
  await fs.writeFile(path.join(fixture.root, 'site.css'), '#host { --contoso: local; }');
  await fs.writeFile(
    path.join(fixture.root, 'report.html'),
    '<html><body><p id="report"></p><script>document.getElementById("report").textContent = "Local " + new URLSearchParams(location.search).get("id");</script></body></html>',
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
      { url: 'https://cdn.contoso.test/site.css', file: 'site.css' },
      { url: 'https://reports.contoso.test/embed', file: 'report.html' },
      { url: 'https://reports.contoso.test/absent', file: 'absent.html' },
    ],
  });
  fixture.onCleanup(() => app.close());
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const page = await browser.newPage();
  const problems = [];
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1') return route.continue();
    problems.push(url.href);
    return route.abort();
  });
  page.on('pageerror', (error) => problems.push(String(error)));
  page.on('console', (message) => {
    if (/Content Security Policy|integrity/i.test(message.text())) problems.push(message.text());
  });
  await page.goto(app.url + '/');
  const frames = [
    'writeln',
    'innerHTML',
    'trusted',
    'row',
    'outerHTML',
    'adjacent',
    'unsafe',
    'shadow',
    'fragment',
    'parsed',
  ];
  for (const name of [...frames, 'imported', 'sibling', 'template', 'last'])
    await page.frameLocator(`iframe[title="${name}"]`).getByText(`Local ${name}`, { exact: true }).waitFor();
  await page.waitForFunction(() => globalThis.loaded?.length === 2);
  assert.deepEqual(await page.evaluate(() => globalThis.loaded), ['write', 'fragment']);
  await page.waitForFunction(
    () => getComputedStyle(document.getElementById('host')).getPropertyValue('--contoso').trim() === 'local',
  );
  assert.equal(await page.evaluate(() => globalThis.kept), true);
  const source = (name) => `https://reports.contoso.test/embed?id=${name}&`;
  assert.match(await page.evaluate(() => globalThis.area), /src="https:\/\/reports\.contoso\.test\/embed\?id=area/);
  assert.equal(await page.evaluate(() => globalThis.inspected), source('inspected') + 'x=1');
  await page.frameLocator('iframe[title="missing"]').getByText('is missing').waitFor();
  const { diagnostics } = await (await fetch(app.url + '/_sim/api/diagnostics')).json();
  const missing = diagnostics.filter(({ code }) => code === 'LOCAL_RESOURCE_MISSING');
  assert.deepEqual(
    missing.map(({ url, file }) => [url, file]),
    [['https://reports.contoso.test/absent', 'absent.html']],
  );
  assert.deepEqual(problems, []);
});

// What a page requests, next to addresses that are only text in it.
const BLOCKED = `<html><head><script src="https://cdn.contoso.test/lib.js?key=invented-secret" integrity="sha256-AAAA" crossorigin="anonymous"></script>
<link rel="stylesheet" href="https://cdn.contoso.test/site.css"><script src="https://cdn.contoso.test/mapped.js"></script></head>
<body><p>https://cdn.contoso.test/text.js</p><img alt="" src="https://img.contoso.test/a.png">
<iframe title="Report" src="https://reports.contoso.test/embed?id=7"></iframe>
<script>
  const late = document.createElement('script');
  late.src = 'https://cdn.contoso.test/late.js';
  document.head.append(late);
</script></body></html>`;

test('a confined page tells the runtime which external URLs were blocked', async (t) => {
  const fixture = await profileFixture(t);
  await fs.writeFile(path.join(fixture.sourceDir, 'web-templates/Main.webtemplate.source.html'), BLOCKED);
  await fs.writeFile(path.join(fixture.root, 'mapped.js'), 'window.mapped = true;');
  const app = await createSimulator({
    sourceDir: fixture.sourceDir,
    projectRoot: fixture.root,
    stateFile: path.join(fixture.root, 'state.json'),
    port: 0,
    watch: false,
    contentPolicyDefaults: { confinePortalPages: true },
    localResources: [{ url: 'https://cdn.contoso.test/mapped.js', file: 'mapped.js' }],
  });
  fixture.onCleanup(() => app.close());
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const page = await browser.newPage();
  const expected = 5;
  let reports = 0;
  const all = new Promise((resolve) => {
    page.on('response', (response) => {
      if (response.url().endsWith('/_sim-local/resources/blocked') && ++reports === expected) resolve();
    });
  });
  await page.goto(app.url + '/');
  await all;
  const { recording, blocked } = await (await fetch(app.url + '/_sim/api/local-resources')).json();
  assert.equal(recording, true);
  assert.deepEqual(
    blocked
      .map(({ url, element, query, integrity, pages }) => [url, element, query, integrity, ...pages])
      .sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    [
      ['https://cdn.contoso.test/late.js', 'script', false, null, '/'],
      ['https://cdn.contoso.test/lib.js', 'script', true, 'sha256-AAAA', '/'],
      ['https://cdn.contoso.test/site.css', 'link', false, null, '/'],
      ['https://img.contoso.test/a.png', null, false, null, '/'],
      ['https://reports.contoso.test/embed', 'iframe', true, null, '/'],
    ],
  );
});
