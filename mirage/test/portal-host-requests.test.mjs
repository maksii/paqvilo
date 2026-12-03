// Requests the portal host and its administration answer by a rule, not by an exception (server.mjs, lib/redirects.mjs,
// lib/response-headers.mjs, lib/state-import.mjs): non-ASCII paths, unsendable header values and malformed bodies.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { resolveUnmatchedRoute } from '../lib/redirects.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const THANKS = encodeURI('/дякуємо/');
const page = (id, name, partial) =>
  `adx_webpageid: ${id}\nadx_name: ${name}\nadx_partialurl: ${partial}\nadx_pagetemplateid: main\nadx_parentpageid: home`;
const SITE = {
  'website.yml': 'adx_websiteid: site\nadx_name: Invented site',
  'Home.webpage.yml':
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: main',
  'About.webpage.yml': page('about', 'About', 'about'),
  'Thanks.webpage.yml': page('thanks', 'Thanks', 'дякуємо'),
  'Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_webtemplateid: main',
  'Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
  'Main.webtemplate.source.html': '<h1>{{ page.title }}</h1>',
  'redirect.yml': [
    '- adx_redirectid: r1\n  adx_name: Old\n  adx_inboundurl: /old\n  adx_redirecturl: /дякуємо/',
    '- adx_redirectid: r2\n  adx_name: Page\n  adx_inboundurl: /old-page\n  adx_webpageid: thanks',
    '- adx_redirectid: r3\n  adx_name: Inbound\n  adx_inboundurl: /Старий\n  adx_redirecturl: /about/',
    '- adx_redirectid: r4\n  adx_name: Encoded\n  adx_inboundurl: /encoded\n  adx_redirecturl: /about/?q=%D0%B4',
  ].join('\n'),
};

async function site(t, files = {}, options = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-host-requests-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, 'site', name)), { recursive: true });
    await fs.writeFile(path.join(root, 'site', name), body);
  }
  const app = await createSimulator({
    sourceDir: path.join(root, 'site'),
    projectRoot: root,
    port: 0,
    watch: false,
    ...options,
  });
  ownedFixture(t).add(() => app.close());
  const get = (target, init) => fetch(app.url + target, { redirect: 'manual', ...init });
  const admin = async (method, route, body) => {
    const response = await fetch(`${app.adminOrigin}/_sim/api${route}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return { app, get, admin };
}

// @test-kind compatibility: RFC 9110 section 5.5 and 10.2.2: a Location value is a URI reference in ASCII, so a target outside ASCII is percent-encoded (RFC 3986)
test('a redirect to a page with a non-ASCII URL sends an encoded Location', async (t) => {
  const { get } = await site(t, SITE);
  for (const [target, location] of [
    ['/old', THANKS],
    ['/old-page', THANKS],
    ['/encoded', '/about/?q=%D0%B4'],
  ]) {
    const response = await get(target);
    assert.equal(response.status, 302, target);
    assert.equal(response.headers.get('location'), location, target);
  }
  assert.equal((await get(THANKS)).status, 200);
});

// @test-kind compatibility: RFC 3986 section 6.2.2: a percent-encoded request path and the record's plain text name the same resource
test('non-ASCII redirect sources, page URLs without the slash and URL history match the encoded request path', async (t) => {
  const { app, get } = await site(t, SITE);
  const redirect = await get('/старий');
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/about/');
  const canonical = await get('/дякуємо?tab=2');
  assert.equal(canonical.status, 301);
  assert.equal(canonical.headers.get('location'), `${THANKS}?tab=2`);
  const portal = { ...app.portal, urlHistory: [{ path: '~/колишня', webPageId: 'about' }] };
  const history = resolveUnmatchedRoute(portal, new URL('/колишня', app.url), { urlHistory: true });
  assert.equal(history.source, 'url-history');
  assert.equal(history.location, '/about/');
  // An encoded delimiter is part of its segment, never a separator.
  assert.equal((await get('/about%2F')).status, 404);
});

// @test-kind contract: mirage/docs/http-headers.md: a value a header cannot carry is not sent, for any HTTP/* setting, and the page still renders
test('an HTTP/* setting a header cannot carry leaves the page rendering without it', async (t) => {
  const setting = (name, value) => `- adx_name: ${name}\n  adx_value: ${JSON.stringify(value)}`;
  const { get } = await site(t, {
    ...SITE,
    'sitesetting.yml': [
      setting('HTTP/X-Frame-Options', 'SAMEORIGIN’'),
      setting('HTTP/Content-Security-Policy', "default-src 'self';\nimg-src *"),
      setting('HTTP/Content-Security-Policy-Report-Only', "default-src 'self' – x"),
    ].join('\n'),
  });
  const response = await get('/');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.doesNotMatch(response.headers.get('content-security-policy') ?? '', /img-src \*/);
  assert.equal(response.headers.get('content-security-policy-report-only'), null);
});

// @test-kind compatibility: RFC 9110 section 9.3.2: HEAD answers as GET does, without a body
test('HEAD answers the fallback search page as GET does', async (t) => {
  const { get } = await site(t, SITE);
  for (const target of ['/search', '/search/?q=a']) {
    const expected = await get(target);
    await expected.arrayBuffer();
    assert.equal(expected.status, 200, target);
    const head = await get(target, { method: 'HEAD' });
    assert.equal(head.status, 200, target);
    assert.equal((await head.arrayBuffer()).byteLength, 0, target);
  }
});

// @test-kind contract: the page URL a form posts is a path of this site (redirects.mjs requestTargetUrl), never another host and never an exception
test('a form submission reads any page URL as a path of the site', async (t) => {
  const { app, get } = await site(t, SITE);
  const submit = async (pageUrl) => {
    const response = await get('/__sim/forms/entityform/00100000-0000-4000-8000-000000000009/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', __requestverificationtoken: app.portalToken },
      body: JSON.stringify({ pageUrl }),
    });
    return [response.status, await response.text()];
  };
  const expected = await submit('/');
  assert.notEqual(expected[0], 500);
  for (const pageUrl of ['//[', '//elsewhere.invalid/x']) assert.deepEqual(await submit(pageUrl), expected, pageUrl);
});

const CODE_SITE = {
  'website.yml': 'adx_websiteid: site\nadx_name: Invented code site',
  'web-pages/home/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  'web-pages/members/Members.webpage.yml':
    'adx_webpageid: members\nadx_name: members\nadx_partialurl: members\nadx_parentpageid: home',
  'webrole.yml': '- adx_webroleid: member\n  adx_name: Member',
  'webpagerule.yml':
    '- adx_webpageaccesscontrolruleid: lock\n  adx_name: Members only\n  adx_webpageid: members\n  adx_right: 2\n  adx_scope: 1\n  adx_webpageaccesscontrolrule_webrole:\n  - member',
  'powerpages.config.json': JSON.stringify({ compiledPath: 'dist', defaultLandingPage: 'index.html' }),
  'dist/index.html': '<!doctype html><html><head><title>Invented</title></head><body>app</body></html>',
  'dist/assets/app.js': 'window.inventedApp = true;',
  'dist/members/report.js': 'window.inventedReport = "members only";',
};

// @test-kind compatibility: RFC 9110 section 12.5.3: a coding with a quality value of 0 is not acceptable
test('a code site build file is not compressed for a client that refuses gzip', async (t) => {
  const { get } = await site(t, CODE_SITE);
  const encoding = async (accept) =>
    (await get('/assets/app.js', { headers: { 'accept-encoding': accept } })).headers.get('content-encoding');
  assert.equal(await encoding('gzip'), 'gzip');
  assert.equal(await encoding('gzip;q=0'), null);
  assert.equal(await encoding('gzip;q=0, identity'), null);
});

// @test-kind security: a build file follows the access rules of its folder's page (liquid-parity.md: each build folder is a web page), as the same file does with a web file record
test('a code site build file under a restricted folder page needs that page read access', async (t) => {
  const { get } = await site(t, CODE_SITE);
  const folder = await get('/members/');
  assert.equal(folder.status, 302);
  for (const target of ['/members/report.js', '/MEMBERS/Report.js']) {
    const response = await get(target);
    assert.equal(response.status, folder.status, target);
    assert.doesNotMatch(await response.text(), /members only/, target);
  }
  assert.equal((await get('/assets/app.js')).status, 200);
});

// @test-kind contract: the administration refuses a malformed body with HTTP 400 before it changes the state (mirage/docs/sim-administration.md)
test('malformed administration bodies answer 400 and leave the state unchanged', async (t) => {
  const { app, admin } = await site(t, SITE, {
    initial: {
      mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid' } },
      tables: { contact: [{ contactid: '00100000-0000-4000-8000-000000000002', lastname: 'Invented' }] },
    },
  });
  const before = app.store.revision;
  for (const [method, route, body] of [
    ['POST', '/state/import', { tables: 5 }],
    ['POST', '/state/import', { tables: { contact: 5 } }],
    ['POST', '/state/import', { tables: { contact: [null] } }],
    ['POST', '/state/import', { mappings: 5 }],
    ['POST', '/state/import', { mappings: { contact: null } }],
    ['POST', '/state/import', { mappings: { contact: { relationships: { parent: null } } } }],
    ['POST', '/state/import', { permissions: 5 }],
    ['POST', '/state/import', { permissions: [null] }],
    ['POST', '/state/import', { plugins: [null] }],
    ['POST', '/state/import', { dataverse: 5 }],
    ['POST', '/mappings', { id: 'x_a', entitySet: 'x_as', idColumn: 'x_aid', relationships: { parent: null } }],
    ['POST', '/mappings', { id: 'x_a', entitySet: 'x_as', idColumn: 'x_aid', relationships: [null] }],
    ['PATCH', '/config', { live: { origin: 5 } }],
    ['PATCH', '/config', { live: { origin: 'not an origin' } }],
    ['POST', '/presets', { id: 5 }],
    ['POST', '/presets', { id: {} }],
    ['POST', '/presets', { id: '' }],
  ]) {
    const answer = await admin(method, route, body);
    assert.equal(answer.status, 400, `${route} ${JSON.stringify(body)}: ${JSON.stringify(answer.body)}`);
  }
  assert.equal(app.store.revision, before);
  assert.equal((await admin('POST', '/presets', { id: 'invented', name: 'Invented' })).status, 201);
});

// @test-kind observation: one anonymous GET per path to a live portal, 2026-12-03: the part from the first "/~" on is the address, with its query, and never another site
test('an application-relative path inside a page path redirects with its query', async (t) => {
  const { get } = await site(t, SITE);
  for (const [route, target] of [
    ['/a/~/page/?x=1', '/page/?x=1'],
    ['/a/~/page?x=1&y=a%20b', '/page?x=1&y=a%20b'],
    ['/a/~/?x=1', '/?x=1'],
    ['/a/~/page/?', '/page/'],
    ['/a/~/p%20q/?x=%2F', '/p%20q/?x=%2F'],
    ['/a/~/~/page/?x=1', '/~/page/?x=1'],
    ['/a/~//evil.example/?x=1', '/evil.example/?x=1'],
    ['/a/~///page//b/?x=1', '/page/b/?x=1'],
    ['/a/%7E/page/?x=1', '/page/?x=1'],
  ]) {
    const response = await get(route);
    assert.deepEqual([response.status, response.headers.get('location')], [302, target], route);
  }
});
