// @test-kind observation: hosted Power Pages capture (2026-12-05, one site, anonymous curl and a signed-in browser): the host's own folders (/scripts, /css, /js, /Areas, /content, /xrm-adx, case-insensitive) answer before any portal page, even a published page at /scripts/; Mirage answers them so only with observed.hostDirectories host-answers
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { makeFixtureDirectory, writeFixtureFiles } from './support/origin-requests.mjs';

const page = (id, name, partial, parent = 'home') =>
  [
    `adx_webpageid: ${id}`,
    `adx_name: ${name}`,
    `adx_partialurl: ${partial}`,
    ...(parent ? [`adx_parentpageid: ${parent}`] : []),
    'adx_pagetemplateid: main',
  ].join('\n');

const portalFiles = {
  'website.yml': 'adx_name: Folder Site\nadx_websiteid: site',
  'web-pages/home/Home.webpage.yml': page('home', 'Home', '/', null),
  'web-pages/scripts/Scripts.webpage.yml': page('scripts', 'Scripts', 'scripts'),
  'web-pages/members/Members.webpage.yml': page('members', 'Members', 'members'),
  'web-pages/not-found/Page-Not-Found.webpage.yml': page('notfound', 'Page Not Found', 'page-not-found'),
  'web-pages/denied/Access-Denied.webpage.yml': page('denied', 'Access Denied', 'access-denied'),
  'page-templates/Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_webtemplateid: main',
  'web-templates/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
  'web-templates/Main.webtemplate.source.html': '<h1 id="title">{{ page.title }}</h1>',
  'webrole.yml': '- adx_webroleid: member\n  adx_name: Member',
  'webpagerule.yml':
    '- adx_webpageaccesscontrolruleid: lock\n  adx_name: Members only\n  adx_webpageid: members\n  adx_right: 2\n  adx_scope: 1\n  adx_webpageaccesscontrolrule_webrole:\n  - member',
  'sitemarker.yml': [
    '- adx_sitemarkerid: m-home\n  adx_name: Home\n  adx_pageid: home',
    '- adx_sitemarkerid: m-404\n  adx_name: Page Not Found\n  adx_pageid: notfound',
    '- adx_sitemarkerid: m-403\n  adx_name: Access Denied\n  adx_pageid: denied',
  ].join('\n'),
  'sitesetting.yml': [
    '- adx_sitesettingid: s1\n  adx_name: Authentication/ApplicationCookie/LoginPath\n  adx_value: /SignIn',
    '- adx_sitesettingid: s2\n  adx_name: Authentication/Registration/Enabled\n  adx_value: "false"',
    '- adx_sitesettingid: s3\n  adx_name: Authentication/Registration/LocalLoginEnabled\n  adx_value: "false"',
  ].join('\n'),
};

const initial = {
  version: 1,
  mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' } },
  tables: { contact: [{ contactid: 'alex', fullname: 'Alex Local', statecode: 0 }] },
  permissions: [],
  simulator: {
    mode: 'local',
    pageMode: 'local',
    permissionSource: 'configured',
    live: { allowWrites: false },
    endpoints: [],
  },
};

const PORTAL_ANSWERS = { hostDirectories: 'portal', evidence: 'Invented site that answers its host folders' };

// Without an observed setting the host answers its folders.
async function simulator(t, observed = null) {
  const dir = await makeFixtureDirectory(t, 'pp-host-directories-');
  await writeFixtureFiles(dir, portalFiles);
  const app = await createSimulator({
    sourceDir: dir,
    stateFile: path.join(dir, 'state.json'),
    port: 0,
    watch: false,
    initial,
    ...(observed ? { observed } : {}),
  });
  ownedFixture(t).add(() => app.close());
  const request = (target, headers = {}) => fetch(app.url + target, { redirect: 'manual', headers });
  return { app, request };
}

const FOLDERS = ['/scripts', '/Scripts', '/css', '/js', '/Areas', '/content', '/xrm-adx'];

test('with observed.hostDirectories portal the site answers host folder paths as any other: its page, its 404, never a host answer', async (t) => {
  const { app, request } = await simulator(t, PORTAL_ANSWERS);
  const headers = signInHeaders(app, 'alex');
  for (const [target, extra] of [
    ['/scripts/', {}],
    ['/scripts/', headers],
  ]) {
    const response = await request(target, extra);
    assert.equal(response.status, 200, target);
    assert.equal(response.headers.get('x-sim-route') === 'host-directory', false, target);
    assert.match(await response.text(), /<h1 id="title">Scripts<\/h1>/, target);
  }
  for (const target of ['/css/', '/js/', '/bin/', '/content', '/xrm-adx/']) {
    const response = await request(target, headers);
    assert.notEqual(response.headers.get('x-sim-route'), 'host-directory', target);
    assert.equal(response.status, 404, target);
    assert.match(await response.text(), /<h1 id="title">Page Not Found<\/h1>/, target);
  }
});

test('a host folder without its slash answers the IIS 301 to the folder, before the canonical page redirect', async (t) => {
  const { app, request } = await simulator(t);
  for (const folder of FOLDERS) {
    const response = await request(folder);
    const location = `${app.url}${folder}/`;
    assert.equal(response.status, 301, folder);
    assert.equal(response.headers.get('location'), location, folder);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=UTF-8', folder);
    assert.equal(
      await response.text(),
      `<head><title>Document Moved</title></head>\n<body><h1>Object Moved</h1>This document may be found <a HREF="${location}">here</a></body>`,
      folder,
    );
  }
  // Any other path without its slash is the site's own answer.
  const unknown = await request('/pqv-nonexistent-xyz');
  assert.equal(unknown.status, 404);
  assert.match(await unknown.text(), /<h1 id="title">Page Not Found<\/h1>/);
});

test('an anonymous visitor at a host folder gets the sign-in redirect a restricted page gets, never the portal page', async (t) => {
  const { request } = await simulator(t);
  const restricted = await request('/members/');
  assert.equal(restricted.status, 302);
  const restrictedLocation = restricted.headers.get('location');
  assert.match(restrictedLocation, /\/SignIn\?ReturnUrl=%2Fmembers%2F$/);
  for (const [target, returnUrl] of [
    ['/scripts/', '%2Fscripts%2F'],
    ['/Scripts/', '%2FScripts%2F'],
    ['/scripts/?a=1', '%2Fscripts%2F%3Fa%3D1'],
    ['/css/', '%2Fcss%2F'],
    ['/js/', '%2Fjs%2F'],
    ['/Areas/', '%2FAreas%2F'],
    ['/content/', '%2Fcontent%2F'],
    ['/xrm-adx/', '%2Fxrm-adx%2F'],
  ]) {
    const response = await request(target);
    assert.equal(response.status, 302, target);
    assert.equal(response.headers.get('location'), restrictedLocation.replace('%2Fmembers%2F', returnUrl), target);
    assert.doesNotMatch(await response.text(), /<h1 id="title">Scripts<\/h1>/, target);
  }
});

test('a signed-in visitor at a host folder gets the IIS 403, with the directory message or an empty body', async (t) => {
  const { app, request } = await simulator(t);
  const headers = signInHeaders(app, 'alex');
  for (const target of ['/scripts/', '/SCRIPTS/', '/css/', '/content/', '/xrm-adx/']) {
    const response = await request(target, headers);
    assert.equal(response.status, 403, target);
    assert.equal(response.headers.get('content-type'), 'text/html', target);
    assert.equal(await response.text(), 'You do not have permission to view this directory or page.', target);
  }
  for (const target of ['/js/', '/Areas/']) {
    const response = await request(target, headers);
    assert.equal(response.status, 403, target);
    assert.equal(response.headers.get('content-type'), null, target);
    assert.equal(await response.text(), '', target);
  }
  // The portal's own pages still answer for the signed-in visitor.
  assert.equal((await request('/', headers)).status, 200);
});

test('the bin folder is hidden: 404 with an empty body', async (t) => {
  const { request } = await simulator(t);
  const response = await request('/bin/');
  assert.equal(response.status, 404);
  assert.equal(await response.text(), '');
});
