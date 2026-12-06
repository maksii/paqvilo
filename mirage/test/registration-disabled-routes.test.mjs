// @test-kind observation: hosted Power Pages capture (2026-12-05, one site, anonymous curl and a signed-in browser): with Authentication/Registration/Enabled false, /register answers an empty 404 and /Account/Login/Register a plain "Not found." 404; /_services/about answers the platform's "Portals" status page, which Mirage answers only with observed.servicesAbout status-page
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { makeFixtureDirectory, writeFixtureFiles } from './support/origin-requests.mjs';

const page = (id, name, partial, parent = 'home') =>
  [
    `adx_webpageid: ${id}`,
    `adx_name: ${name}`,
    `adx_partialurl: ${partial}`,
    ...(parent ? [`adx_parentpageid: ${parent}`] : []),
    'adx_pagetemplateid: main',
  ].join('\n');

const setting = (id, name, value) => `- adx_sitesettingid: ${id}\n  adx_name: ${name}\n  adx_value: "${value}"`;

const portalFiles = (registration) => ({
  'website.yml': 'adx_name: Registration Site\nadx_websiteid: site',
  'web-pages/home/Home.webpage.yml': page('home', 'Home', '/', null),
  'web-pages/not-found/Page-Not-Found.webpage.yml': page('notfound', 'Page Not Found', 'page-not-found'),
  'page-templates/Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_webtemplateid: main',
  'web-templates/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
  'web-templates/Main.webtemplate.source.html': '<h1 id="title">{{ page.title }}</h1>',
  'sitemarker.yml': [
    '- adx_sitemarkerid: m-home\n  adx_name: Home\n  adx_pageid: home',
    '- adx_sitemarkerid: m-404\n  adx_name: Page Not Found\n  adx_pageid: notfound',
  ].join('\n'),
  'sitesetting.yml': [
    setting('s1', 'Authentication/ApplicationCookie/LoginPath', '/SignIn'),
    setting('s2', 'Authentication/Registration/Enabled', String(registration)),
    setting('s3', 'Authentication/Registration/OpenRegistrationEnabled', 'false'),
    setting('s4', 'Authentication/Registration/LocalLoginEnabled', 'false'),
  ].join('\n'),
});

const initial = {
  version: 1,
  mappings: {},
  tables: {},
  permissions: [],
  simulator: {
    mode: 'local',
    pageMode: 'local',
    permissionSource: 'configured',
    live: { allowWrites: false },
    endpoints: [],
  },
};

async function simulator(t, { registration = false, observed = null } = {}) {
  const dir = await makeFixtureDirectory(t, 'pp-registration-routes-');
  await writeFixtureFiles(dir, portalFiles(registration));
  const app = await createSimulator({
    sourceDir: dir,
    stateFile: path.join(dir, 'state.json'),
    port: 0,
    watch: false,
    initial,
    ...(observed ? { observed } : {}),
  });
  ownedFixture(t).add(() => app.close());
  return (target) => fetch(app.url + target, { redirect: 'manual' });
}

// The capture (od -c of the response body): CRLF line endings, no line break after the closing comment.
const ABOUT = [
  '<!DOCTYPE html >',
  '<html>',
  '  <head>',
  '    <title>Portals</title>',
  '    <link href="/css/bootstrap.min.css" rel="stylesheet" />',
  '  </head>',
  '  <body>',
  '    <div class="container">',
  '      <div>',
  '        <h2>Portals</h2>',
  '      </div>',
  '    </div>',
  '  </body>',
  '</html>',
  '<!-- Page OK -->',
].join('\r\n');

test('with registration disabled, /register answers 404 with an empty text/html body', async (t) => {
  const request = await simulator(t);
  for (const target of ['/register', '/Register/']) {
    const response = await request(target);
    assert.equal(response.status, 404, target);
    assert.equal(response.headers.get('content-type'), 'text/html', target);
    assert.equal(response.headers.get('content-length'), '0', target);
    assert.equal(await response.text(), '', target);
  }
});

test('with registration disabled, /Account/Login/Register answers a plain-text 404 "Not found."', async (t) => {
  const request = await simulator(t);
  const response = await request('/Account/Login/Register');
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await response.text(), 'Not found.');
});

test('/_services/about answers the platform status page, by default and with observed.servicesAbout status-page', async (t) => {
  for (const observed of [null, { servicesAbout: 'status-page', evidence: 'Invented hosted status page capture' }]) {
    const response = await (await simulator(t, { observed }))('/_services/about');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(await response.text(), ABOUT);
  }
});

// @test-kind contract: with not-served /_services/about is the site's own answer, as for any unknown path
test('with observed.servicesAbout not-served, /_services/about is answered by the site', async (t) => {
  const request = await simulator(t, {
    observed: { servicesAbout: 'not-served', evidence: 'Invented site without the status page' },
  });
  const response = await request('/_services/about');
  assert.equal(response.status, 404);
  assert.match(await response.text(), /<h1 id="title">Page Not Found<\/h1>/);
});

// @test-kind contract: registration-enabled answers were not captured; they keep the existing local sign-in routes
test('with registration enabled, the registration routes keep the local sign-in answers', async (t) => {
  const request = await simulator(t, { registration: true });
  const register = await request('/Account/Login/Register');
  assert.equal(register.status, 200);
  assert.notEqual((await request('/register')).status, 404);
});
