// @test-kind contract: Sign-in, session cookies and return routes are designed runtime behaviour of the simulator.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTH_COOKIE,
  authCookieName,
  authRoute,
  cookieRequestHeader,
  createAuthSessions,
  parseCookies,
  returnUrlParameter,
  safeReturnUrl,
  signInContent,
} from '../lib/auth-session.mjs';
import { signInContext, signInHeaders } from '../testing/session.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { makeFixtureDirectory, startLocalSimulator, writeFixtureFiles } from './support/origin-requests.mjs';

const page = (id, name, partial, parent = 'home') =>
  [
    `adx_webpageid: ${id}`,
    `adx_name: ${name}`,
    `adx_partialurl: ${partial}`,
    ...(parent ? [`adx_parentpageid: ${parent}`] : []),
    'adx_pagetemplateid: main',
  ].join('\n');

const portalFiles = {
  'website.yml': [
    'adx_name: Session Site',
    'adx_websiteid: site',
    'adx_headerwebtemplateid: header',
    'adx_footerwebtemplateid: footer',
    'adx_defaultlanguage: lang-en',
    'adx_website_language: 1033',
  ].join('\n'),
  'websitelanguage.yml': '- adx_websitelanguageid: lang-en\n  adx_name: English',
  'web-pages/home/Home.webpage.yml': page('home', 'Home', '/', null),
  'web-pages/members/Members.webpage.yml': page('members', 'Members', 'members'),
  'web-pages/profile/Profile.webpage.yml': page('profile', 'Profile', 'profile'),
  'web-pages/not-found/Page-Not-Found.webpage.yml': page('notfound', 'Page Not Found', 'page-not-found'),
  'web-pages/denied/Access-Denied.webpage.yml': page('denied', 'Access Denied', 'access-denied'),
  'page-templates/Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_webtemplateid: main',
  'web-templates/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
  'web-templates/Main.webtemplate.source.html':
    '<h1 id="title">{{ page.title }}</h1><p id="user">{% if user %}{{ user.fullname }}{% else %}anonymous{% endif %}</p>{% fetchxml items %}<fetch><entity name="sample_item"><attribute name="sample_name"/></entity></fetch>{% endfetchxml %}<p id="items">{{ items.results.entities.size }}</p>',
  'web-templates/Header.webtemplate.yml': 'adx_webtemplateid: header\nadx_name: Header',
  'web-templates/Header.webtemplate.source.html':
    '<header id="site-header">{% if user %}<span id="who">{{ user.fullname }}</span> <a id="sign-out" href="{{ website.sign_out_url_substitution }}">Sign out</a>{% else %}<a id="sign-in" href="{{ website.sign_in_url_substitution }}">Sign in</a>{% endif %}</header>',
  'web-templates/Footer.webtemplate.yml': 'adx_webtemplateid: footer\nadx_name: Footer',
  'web-templates/Footer.webtemplate.source.html': '<footer id="site-footer">Session footer</footer>',
  'webrole.yml': [
    '- adx_webroleid: member\n  adx_name: Member',
    '- adx_webroleid: signedin\n  adx_name: Authenticated Users\n  adx_authenticatedusersrole: true',
    '- adx_webroleid: visitors\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true',
  ].join('\n'),
  'webpagerule.yml':
    '- adx_webpageaccesscontrolruleid: lock\n  adx_name: Members only\n  adx_webpageid: members\n  adx_right: 2\n  adx_scope: 1\n  adx_webpageaccesscontrolrule_webrole:\n  - member',
  'sitemarker.yml': [
    '- adx_sitemarkerid: m-home\n  adx_name: Home\n  adx_pageid: home',
    '- adx_sitemarkerid: m-404\n  adx_name: Page Not Found\n  adx_pageid: notfound',
    '- adx_sitemarkerid: m-403\n  adx_name: Access Denied\n  adx_pageid: denied',
    '- adx_sitemarkerid: m-profile\n  adx_name: Profile\n  adx_pageid: profile',
  ].join('\n'),
  'sitesetting.yml': [
    '- adx_sitesettingid: s1\n  adx_name: Webapi/sample_item/enabled\n  adx_value: "true"',
    '- adx_sitesettingid: s2\n  adx_name: Webapi/sample_item/fields\n  adx_value: sample_name',
    '- adx_sitesettingid: s3\n  adx_name: Authentication/Registration/LocalLoginEnabled\n  adx_value: "false"',
    '- adx_sitesettingid: s4\n  adx_name: Authentication/OpenIdConnect/AzureAD/Caption\n  adx_value: Work account',
  ].join('\n'),
};

const ITEM = '11111111-1111-4111-8111-111111111111';
const NOTE = '22222222-2222-4222-8222-222222222222';
const initialState = (identity = { contactId: 'alex', roleSource: 'memberships', roles: [] }) => ({
  version: 1,
  mappings: {
    contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
    account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' },
    sample_item: { entitySet: 'sample_items', idColumn: 'sample_itemid', nameColumn: 'sample_name' },
    annotation: { entitySet: 'annotations', idColumn: 'annotationid' },
  },
  tables: {
    contact: [
      {
        contactid: 'alex',
        fullname: 'Alex Local',
        parentcustomerid: { id: 'helios', logical_name: 'account' },
        statecode: 0,
      },
      {
        contactid: 'blair',
        fullname: 'Blair Local',
        parentcustomerid: { id: 'boreal', logical_name: 'account' },
        statecode: 0,
      },
      { contactid: 'carol', fullname: 'Carol Inactive', statecode: 1 },
    ],
    account: [
      { accountid: 'helios', name: 'Helios' },
      { accountid: 'boreal', name: 'Boreal' },
    ],
    sample_item: [
      { sample_itemid: ITEM, sample_name: 'First' },
      { sample_itemid: '33333333-3333-4333-8333-333333333333', sample_name: 'Second' },
    ],
    annotation: [
      {
        annotationid: NOTE,
        subject: 'Evidence',
        filename: 'evidence.txt',
        mimetype: 'text/plain',
        documentbody: Buffer.from('evidence').toString('base64'),
        objectid: { id: ITEM, logical_name: 'sample_item' },
      },
    ],
  },
  permissions: [
    { id: 'items', entity: 'sample_item', roles: ['Member'], scope: 'global', operations: ['read'] },
    { id: 'notes', entity: 'annotation', roles: ['Member'], scope: 'global', operations: ['read'] },
  ],
  settings: { permissionMode: 'enforce' },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    permissionSource: 'configured',
    identity,
    contactRoles: [{ contactId: 'alex', roleId: 'member' }],
    live: { allowWrites: false },
    endpoints: [],
  },
});

async function simulator(t, initial = initialState(), { clock, settings = [], identityProvider } = {}) {
  const dir = await makeFixtureDirectory(t, 'pp-auth-');
  await writeFixtureFiles(dir, {
    ...portalFiles,
    'sitesetting.yml': [portalFiles['sitesetting.yml'], ...settings].join('\n'),
  });
  const app = await startLocalSimulator(t, dir, initial, { clock, identityProvider });
  const state = await (await fetch(app.url + '/__sim/api/state?summary=1')).json();
  // A browser sends Fetch Metadata (Sec-Fetch-Site) with every request.
  const browser = (target, { cookie, headers = {}, ...init } = {}) =>
    fetch(app.url + target, {
      redirect: 'manual',
      ...init,
      headers: { 'sec-fetch-site': 'same-origin', ...(cookie ? { cookie } : {}), ...headers },
    });
  // The browser's request token and the binding cookie it pairs with (tokens pair with the browser by default).
  const signInPage = async (cookie) => {
    const page = await browser('/_layout/tokenhtml', { cookie });
    return { token: formToken(await page.text()), binding: bindingCookie(page) };
  };
  // `cookie`: the browser's earlier cookies, for a browser the configured identity would otherwise sign in.
  const signIn = async (contactId, returnUrl = '/', cookie) => {
    const { token, binding } = await signInPage(cookie);
    const response = await browser('/SignIn', {
      method: 'POST',
      cookie: [cookie, binding].filter(Boolean).join('; '),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ contactId, ReturnUrl: returnUrl, __RequestVerificationToken: token }),
    });
    return { response, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? null };
  };
  return { app, csrf: state.csrf, browser, signIn, signInPage };
}

const formToken = (html) => /name="__RequestVerificationToken" type="hidden" value="([^"]+)"/.exec(html)?.[1];
const bindingCookie = (response) =>
  response.headers
    .getSetCookie()
    .find((cookie) => cookie.includes('-request-binding-'))
    ?.split(';')[0];

const text = async (response) => response.text();
const field = (html, id) => new RegExp(`id="${id}">([^<]*)<`).exec(html)?.[1] ?? null;

test('session cookies are signed, scoped and reject tampering', () => {
  const sessions = createAuthSessions({ secret: Buffer.from('fixed secret for the test') });
  const cookie = sessions.cookie({ contactId: 'alex' });
  assert.match(cookie, new RegExp(`^${AUTH_COOKIE}=[^;]+; Path=/; HttpOnly; SameSite=Lax$`));
  const header = cookie.split(';')[0];
  assert.deepEqual(sessions.read(header), { contactId: 'alex' });
  assert.deepEqual(sessions.read(`other=1; ${header}`), { contactId: 'alex' });
  assert.deepEqual(sessions.read(sessions.cookie({ contactId: null }).split(';')[0]), { contactId: null });
  assert.deepEqual(sessions.read(sessions.cookie({ contactId: 'zed', roles: ['Member'] }).split(';')[0]), {
    contactId: 'zed',
    roles: ['Member'],
  });
  const [name, value] = header.split('=');
  const tampered = `${name}=${Buffer.from(JSON.stringify({ c: 'blair' })).toString('base64url')}.${value.split('.')[1]}`;
  assert.equal(sessions.read(tampered), null);
  assert.equal(createAuthSessions().read(header), null);
  assert.equal(sessions.read('paqvilo-mirage-auth=garbage'), null);
  assert.equal(sessions.read(''), null);
  assert.deepEqual(parseCookies('a=1; b = two=2;; c'), { a: '1', b: 'two=2' });
  // Runtimes on other ports use their own cookie names in the same browser.
  assert.equal(authCookieName(8787), 'paqvilo-mirage-auth-8787');
  assert.equal(authCookieName(null), AUTH_COOKIE);
  const sample = createAuthSessions({ name: () => authCookieName(8787) });
  const second = createAuthSessions({ name: authCookieName(8788) });
  const both = `${sample.cookie({ contactId: 'alex' }).split(';')[0]}; ${second.cookie({ contactId: 'blair' }).split(';')[0]}`;
  assert.equal(sample.name, 'paqvilo-mirage-auth-8787');
  assert.deepEqual([sample.read(both), second.read(both)], [{ contactId: 'alex' }, { contactId: 'blair' }]);
});

// @test-kind security: an open redirect through the return URL would send a signed-in user to another site.
test('return URLs must be same-origin relative paths', () => {
  for (const [value, expected] of [
    ['/members/?tab=1#top', '/members/?tab=1#top'],
    ['/', '/'],
    ['/a/../b?x=1', '/b?x=1'],
    ['//evil.example/x', '/'],
    ['/%2F/evil.example', '/'],
    ['/.//evil.example', '/'],
    ['/a/..//evil.example', '/'],
    ['/%2e//evil.example', '/'],
    ['/%2e%2e//evil.example', '/'],
    ['https://evil.example/', '/'],
    ['javascript:alert(1)', '/'],
    ['/\\evil.example', '/'],
    ['members/', '/'],
    ['', '/'],
    [null, '/'],
  ])
    assert.equal(safeReturnUrl(value), expected, String(value));
  assert.equal(returnUrlParameter(new URLSearchParams('RETURNURL=%2Fx%2F')), '/x/');
  assert.equal(returnUrlParameter(new URLSearchParams('other=1')), null);
});

test('sign-in and sign-out routes follow the platform paths', () => {
  for (const pathname of [
    '/SignIn',
    '/signin/',
    '/Account/Login',
    '/account/login/login',
    '/Account/Login/ExternalLogin',
    '/Account/Login/Register',
  ])
    assert.deepEqual(authRoute(pathname, 'GET'), { kind: 'sign-in-page' }, pathname);
  assert.deepEqual(authRoute('/SignIn', 'POST'), { kind: 'sign-in-post' });
  assert.deepEqual(authRoute('/Account/Login/ExternalLogin', 'POST'), { kind: 'sign-in-page' });
  assert.deepEqual(authRoute('/Account/Login/LogOff', 'GET'), { kind: 'sign-out' });
  for (const pathname of ['/signin/extra', '/Account/Manage', '/members/'])
    assert.equal(authRoute(pathname, 'GET'), null, pathname);
});

test('configured authentication routes trim trailing slashes in linear time without changing route identity', () => {
  for (const [pathname, loginPath] of [
    ['/CuStOm/LoGiN////', '/custom/login/'],
    ['////', '/'],
    ['', ''],
    ['/signin////', '/SIGNIN'],
  ]) {
    assert.deepEqual(authRoute(pathname, 'GET', { loginPath }), { kind: 'sign-in-page' });
    assert.deepEqual(authRoute(pathname, 'POST', { loginPath }), { kind: 'sign-in-post' });
  }
  assert.equal(
    authRoute('/custom//login/', 'GET', { loginPath: '/custom/login' }),
    null,
    'internal slashes are preserved',
  );
  assert.equal(
    authRoute('/Account/Login/LogOff////', 'GET'),
    null,
    'configured-route trimming does not broaden sign-out matching',
  );
  const nearMatch = '/' + '/'.repeat(200_000) + 'x';
  // Count the characters the trimming reads instead of timing it: a single backward scan reads each trailing slash
  // once and the first other character once, where a repeated suffix scan (/\/+$/ backtracking) would be quadratic.
  const codePointAt = String.prototype.codePointAt;
  let reads = 0;
  String.prototype.codePointAt = function (...args) {
    reads++;
    return codePointAt.apply(this, args);
  };
  try {
    assert.equal(authRoute(nearMatch, 'GET', { loginPath: '/custom/login' }), null);
    assert.equal(authRoute('/custom/login', 'GET', { loginPath: nearMatch }), null);
    assert.deepEqual(authRoute('/custom/login' + '/'.repeat(200_000), 'GET', { loginPath: '/custom/login' }), {
      kind: 'sign-in-page',
    });
  } finally {
    String.prototype.codePointAt = codePointAt;
  }
  // Six compared values read one non-slash character each; one of them also reads its 200,000 trailing slashes.
  assert.equal(reads, 6 + 200_000, 'long slash runs must be read once, not rescanned');
});

test('the sign-in content lists personas, labels the simulation and escapes values', () => {
  const html = signInContent({
    personas: [
      { contactId: 'b', name: 'Blair <b>', roles: [], accountName: null },
      { contactId: 'a', name: 'Alex', roles: ['Member', 'Reviewer'], accountName: 'Helios & Co' },
    ],
    defaultContactId: 'a',
    returnUrl: '/members/?x="1"',
    anonymousUrl: '/',
    csrf: 'token-1',
  });
  assert.match(html, /Local sign-in simulation/);
  assert.match(html, /This site configures no external identity provider/);
  assert.ok(html.indexOf('Alex') < html.indexOf('Blair'), 'the default persona is listed first');
  assert.match(
    html,
    /<strong>Alex<\/strong> · Helios &amp; Co <span class="label label-info">default persona<\/span><br><small>Member, Reviewer<\/small>/,
  );
  assert.match(html, /Blair &lt;b&gt;/);
  assert.match(html, /no web roles/);
  assert.match(
    html,
    /name="ReturnUrl" value="\/members\/\?x=&quot;1&quot;"><input name="__RequestVerificationToken" type="hidden" value="token-1">/,
  );
  // Anonymous visitors see the page, so "Continue anonymously" is a plain link.
  assert.match(html, /<a class="paqvilo-mirage-continue-anonymously" href="\/">Continue anonymously<\/a>/);
  assert.doesNotMatch(html, /ExternalLogin|password|microsoftonline|b2clogin/i);
  const external = signInContent({
    providers: [{ id: 'https://login.windows.net/tenant/', name: 'AzureAD', caption: 'Sign in <ExampleApp>' }],
    showPersonas: false,
    csrf: 'token-2',
    returnUrl: '/members/',
    invitationCode: 'CODE&1',
    redeemInvitation: true,
  });
  assert.match(
    external,
    /<div class="row"><div class="col-md-6"><form action="\/Account\/Login\/ExternalLogin\?ReturnUrl=%2Fmembers%2F" method="post"><input name="__RequestVerificationToken" type="hidden" value="token-2"><input name="InvitationCode" type="hidden" value="CODE&amp;1"><div class=""><h2 class="login-heading-section" id="external-login-heading"><span class="xrm-editable-text xrm-attribute"><span class="xrm-attribute-value-encoded xrm-attribute-value">Sign in with an external account<\/span><\/span><\/h2><div [^>]*class="validation-summary-valid [^>]*id="loginValidationSummary"[^>]*><ul><li style="display:none"><\/li><\/ul><\/div><div id="6_ctl00_AzureADRebrandDisclaimer"><\/div><button name="provider" type="submit" class="btn btn-primary btn-line" id="https:\/\/login.windows.net\/tenant\/" title="Sign in with your Sign in &lt;ExampleApp&gt; account." value="https:\/\/login.windows.net\/tenant\/">Sign in &lt;ExampleApp&gt;<\/button><\/div><\/form><\/div><\/div>/,
  );
  assert.match(external, /href="\/Account\/Login\/RedeemInvitation\?ReturnUrl=%2Fmembers%2F">Redeem invitation/);
  // The account layout: #content-container > #content > account tabs + #mainContent (page copy first).
  const tabs = signInContent({
    providers: [{ id: 'p', caption: 'P' }],
    showPersonas: false,
    returnUrl: '/m/',
    registerTab: true,
    redeemTab: true,
    copy: '<p>Copy</p>',
  });
  assert.match(
    tabs,
    /^<div id="content-container" class="container wrapper-body" role="main"><div id="content"><ul class="nav nav-tabs nav-account" role="tablist" onkeydown="navigation\(event\)"><li role="none" class="nav-item"><a class="nav-link active" role="tab" aria-selected="True" href="javascript:void\(0\)" aria-label="Sign in" title="Sign in"><span class="fa fa-sign-in" aria-hidden="true"><\/span> Sign in<\/a><\/li><li role="none" class="nav-item"><a class="nav-link " role="tab" aria-selected="False" href="\/Account\/Login\/Register\?returnUrl=%2Fm%2F" aria-label="Register" title="Register">Register<\/a><\/li><li role="none" class="nav-item"><a class="nav-link {2}" role="tab" aria-selected="False" href="\/Register\?returnUrl=%2Fm%2F" aria-label="Redeem invitation" title="Redeem invitation">Redeem invitation<\/a><\/li><\/ul><script type="text\/javascript">[\s\S]*?window\.navigation = [\s\S]*?<\/script><div class="page-content" id="mainContent"><div class="xrm-editable-html xrm-attribute page-copy"><div class="xrm-attribute-value"><p>Copy<\/p><\/div><\/div><div class="row">/,
  );
  assert.doesNotMatch(tabs, /paqvilo-mirage-redeem-invitation/);
  assert.doesNotMatch(external, /paqvilo-mirage-persona|Continue anonymously|Local sign-in simulation/);
  assert.match(signInContent({ showPersonas: false }), /No sign-in method is available/);
});

test('portal requests are anonymous without a session cookie, whoever the client is', async (t) => {
  const { app, browser, signIn } = await simulator(t);
  // The configured persona (Alex, a member) is not an implicit login for a browser.
  const anonymous = await browser('/members/?tab=1');
  assert.equal(anonymous.status, 302);
  assert.equal(anonymous.headers.get('location'), app.url + '/en-US/SignIn?ReturnUrl=%2Fmembers%2F%3Ftab%3D1');
  assert.match(await text(anonymous), /<title>Access Denied/);
  const home = await text(await browser('/'));
  assert.equal(field(home, 'user'), 'anonymous');
  assert.equal(field(home, 'items'), '0');
  assert.match(home, /<a id="sign-in" href="\/SignIn\?returnUrl=%2F">Sign in<\/a>/);
  assert.equal((await browser('/_api/sample_items?$select=sample_name')).status, 403);
  assert.equal((await browser(`/_entity/annotation/${NOTE}`)).status, 404);
  // Without Fetch Metadata (scripts, tests) the visitor is anonymous as well ...
  assert.equal((await fetch(app.url + '/members/', { redirect: 'manual' })).status, 302);
  assert.equal(field(await (await fetch(app.url + '/')).text(), 'user'), 'anonymous');
  // ... until the tool signs in explicitly (simulator.signIn, test/helpers/session.mjs).
  const script = await fetch(app.url + '/members/', { headers: signInHeaders(app, 'alex') });
  assert.equal(script.status, 200);
  assert.equal(field(await script.text(), 'user'), 'Alex Local');
  // Signing in sets the session cookie and returns to the requested page.
  const { response, cookie } = await signIn('alex', '/members/?tab=1');
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/members/?tab=1');
  assert.match(
    response.headers.get('set-cookie'),
    new RegExp(`^${authCookieName(new URL(app.url).port)}=[^;]+; Path=/; HttpOnly; SameSite=Lax$`),
  );
  const members = await text(await browser('/members/', { cookie }));
  assert.equal(field(members, 'user'), 'Alex Local');
  assert.equal(field(members, 'who'), 'Alex Local');
  assert.equal(field(members, 'items'), '2');
  assert.match(members, /<a id="sign-out" href="\/Account\/Login\/LogOff\?returnUrl=%2Fmembers%2F">Sign out<\/a>/);
  const api = await browser('/_api/sample_items?$select=sample_name', { cookie });
  assert.equal(api.status, 200);
  assert.equal((await api.json()).value.length, 2);
  const note = await browser(`/_entity/annotation/${NOTE}`, { cookie });
  assert.equal(note.status, 200);
  assert.equal(await note.text(), 'evidence');
  // The profile page requires a signed-in user.
  assert.equal((await browser('/profile/')).status, 302);
  assert.equal((await browser('/profile/', { cookie })).status, 200);
  // A signed-in persona without the page role sees Access Denied (403).
  const blair = await signIn('blair');
  const denied = await browser('/members/', { cookie: blair.cookie });
  assert.equal(denied.status, 403);
  assert.match(await text(denied), /<title>Access Denied/);
  // Tampered or foreign cookies are anonymous.
  assert.equal(
    (await browser('/members/', { cookie: `${authCookieName(new URL(app.url).port)}=forged.value` })).status,
    302,
  );
});

// @test-kind contract+observation: the local sign-in page is designed runtime behaviour; an anonymous LogOff's sign-in redirect is hosted session F4 (paqvilo-developer hosted-f4 accounts lifecycle runs a and b).
test('the sign-in page renders in the site shell; sign-in validates personas and return URLs; sign-out ends the session', async (t) => {
  const { browser, signIn, signInPage, csrf } = await simulator(t);
  const hop = await browser('/en-US/signin?ReturnUrl=%2Fmembers%2F');
  assert.equal(hop.status, 302);
  assert.equal(hop.headers.get('location'), '/signin?ReturnUrl=%2Fmembers%2F');
  const page = await browser(hop.headers.get('location'));
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-sim-route'), 'sign-in-page');
  const html = await text(page);
  assert.match(html, /<header id="site-header"><a id="sign-in"/);
  assert.match(html, /<footer id="site-footer">Session footer<\/footer>/);
  // Outside the site map the layout title is the home page title; the page script then shows the active tab.
  assert.match(html, /<title>Home/);
  assert.match(html, /Local sign-in simulation/);
  assert.match(
    html,
    /<strong>Alex Local<\/strong> · Helios <span class="label label-info">default persona<\/span><br><small>[^<]*Member/,
  );
  assert.match(html, /<strong>Blair Local<\/strong> · Boreal<br>/);
  assert.doesNotMatch(html, /Carol Inactive/);
  assert.match(html, /name="ReturnUrl" value="\/members\/"/);
  // Members is not readable anonymously, so "Continue anonymously" goes home.
  assert.match(html, /href="\/">Continue anonymously/);
  // LocalLoginEnabled is false, but without an external provider the personas stay listed.
  assert.match(html, /This site configures no external identity provider/);
  assert.doesNotMatch(html, /login-heading-section/);
  // Submit exactly what the rendered form posts for Alex (URL-encoded, as a browser does).
  const action = /<form method="post" action="([^"]+)">/.exec(html)[1];
  const hidden = /name="ReturnUrl" value="([^"]*)"/.exec(html)[1];
  const button = /name="contactId" value="([^"]*)">Sign in<\/button><strong>Alex Local/.exec(html)[1];
  const submitted = await browser(action, {
    method: 'POST',
    cookie: bindingCookie(page),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ReturnUrl: hidden, contactId: button, __RequestVerificationToken: formToken(html) }),
  });
  assert.equal(submitted.status, 302);
  assert.equal(submitted.headers.get('location'), '/members/');
  const submittedCookie = submitted.headers.get('set-cookie').split(';')[0];
  assert.equal(field(await text(await browser('/members/', { cookie: submittedCookie })), 'user'), 'Alex Local');
  // The LogOff GET the header link sends.
  const logOff = await browser('/Account/Login/LogOff?returnUrl=%2F', { cookie: submittedCookie });
  assert.equal(logOff.status, 302);
  assert.equal(logOff.headers.get('location'), '/');
  assert.equal(
    field(await text(await browser('/', { cookie: logOff.headers.get('set-cookie').split(';')[0] })), 'user'),
    'anonymous',
  );
  for (const target of [
    '/SignIn',
    '/signin',
    '/Account/Login',
    '/Account/Login/ExternalLogin',
    '/Account/Login/Register',
  ]) {
    const response = await browser(target);
    assert.equal(response.status, 200, target);
    assert.match(await text(response), /Local sign-in simulation/, target);
  }
  // ExternalLogin POSTs need the anti-forgery token and a provider of the site.
  for (const [body, message] of [
    [{ provider: 'https://login.example/' }, /The anti-forgery token is missing or invalid/],
    [
      { provider: 'https://login.example/', __RequestVerificationToken: csrf },
      /The provider &quot;https:\/\/login.example\/&quot; is not an identity provider of this site\./,
    ],
  ]) {
    const response = await browser('/Account/Login/ExternalLogin?returnUrl=%2Fmembers%2F', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
    });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('x-sim-route'), 'sign-in-page');
    assert.match(await text(response), message);
  }
  // Only same-origin relative return URLs are followed.
  for (const returnUrl of ['//evil.example/x', 'https://evil.example/', '/\\evil.example'])
    assert.equal((await signIn('alex', returnUrl)).response.headers.get('location'), '/', returnUrl);
  // Unknown or inactive contacts are rejected with the sign-in page.
  for (const contactId of ['nobody', 'carol', '']) {
    const rejected = await signIn(contactId, '/members/');
    assert.equal(rejected.response.status, 400, contactId);
    assert.equal(rejected.cookie, null, contactId);
    assert.match(await text(rejected.response), /Choose an active local persona to sign in\./);
  }
  // The rendered page's form posts contactId and ReturnUrl (URL-encoded); JSON works too.
  const jsonForm = await signInPage();
  const posted = await browser('/SignIn', {
    method: 'POST',
    cookie: jsonForm.binding,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contactId: 'blair', ReturnUrl: '/members/', __RequestVerificationToken: jsonForm.token }),
  });
  assert.equal(posted.status, 302);
  assert.equal(posted.headers.get('location'), '/members/');
  assert.match(posted.headers.get('set-cookie'), /^paqvilo-mirage-auth-\d+=[^;]+; Path=\/; HttpOnly; SameSite=Lax$/);
  const { response: formPost, cookie } = await signIn('alex');
  assert.equal(formPost.status, 302);
  assert.equal(formPost.headers.get('location'), '/');
  // Already signed in: the sign-in page returns to ReturnUrl (or /).
  const again = await browser('/SignIn?ReturnUrl=%2Fmembers%2F', { cookie });
  assert.equal(again.status, 302);
  assert.equal(again.headers.get('location'), '/members/');
  // Sign-out ends the session and returns to the validated returnUrl.
  const out = await browser('/Account/Login/LogOff?returnUrl=%2Fmembers%2F', { cookie });
  assert.equal(out.status, 302);
  assert.equal(out.headers.get('location'), '/members/');
  const signedOut = out.headers.get('set-cookie').split(';')[0];
  assert.notEqual(signedOut, cookie);
  assert.equal((await browser('/members/', { cookie: signedOut })).status, 302);
  assert.equal(field(await text(await browser('/', { cookie: signedOut })), 'user'), 'anonymous');
  const { cookie: again2 } = await signIn('alex');
  assert.equal(
    (await browser('/Account/Login/LogOff?returnUrl=https%3A%2F%2Fevil.example', { cookie: again2 })).headers.get(
      'location',
    ),
    '/',
  );
  for (const cookieHeader of [undefined, signedOut]) {
    const anonymous = await browser('/Account/Login/LogOff?returnUrl=%2F', { cookie: cookieHeader });
    assert.equal(anonymous.status, 302);
    // Hosted session F4 (paqvilo-developer hosted-f4 accounts lifecycle runs a and b): the log-off path as it is.
    assert.equal(anonymous.headers.get('location'), '/SignIn?ReturnUrl=/Account/Login/LogOff');
    assert.equal(anonymous.headers.get('set-cookie'), null);
  }
});

test('the session API signs the calling browser in and out (CSRF-protected) with optional role overrides', async (t) => {
  const { app, csrf, browser, signIn } = await simulator(t);
  const api = (route, body, { cookie, token = csrf } = {}) =>
    fetch(app.adminOrigin + '/_sim/api/session' + route, {
      method: body ? 'POST' : 'GET',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-sim-csrf': token } : {}),
        ...(cookie ? { cookie } : {}),
        'sec-fetch-site': 'same-origin',
        ...(body ? { origin: app.adminOrigin } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const anonymous = await (await api('')).json();
  assert.equal(anonymous.signedIn, false);
  assert.equal(anonymous.defaultPersona.contactId, 'alex');
  const { cookie } = await signIn('alex');
  const current = await (await api('?returnUrl=%2Fmembers%2F', null, { cookie })).json();
  assert.deepEqual(
    {
      signedIn: current.signedIn,
      contactId: current.contactId,
      name: current.name,
      accountId: current.accountId,
      member: current.roles.includes('Member'),
      returnUrl: current.returnUrl,
    },
    {
      signedIn: true,
      contactId: 'alex',
      name: 'Alex Local',
      accountId: 'helios',
      member: true,
      returnUrl: '/members/',
    },
  );
  assert.equal((await api('/sign-in', { contactId: 'blair' }, { token: null })).status, 403);
  assert.equal((await api('/sign-in', { contactId: 'nobody' })).status, 404);
  const blair = await api('/sign-in', { contactId: 'blair', returnUrl: '//evil.example' });
  assert.equal(blair.status, 200);
  const blairBody = await blair.json();
  assert.equal(blairBody.contactId, 'blair');
  assert.equal(blairBody.returnUrl, '/');
  assert.equal(blairBody.cookie.name, authCookieName(new URL(app.url).port));
  const blairCookie = blair.headers.get('set-cookie').split(';')[0];
  assert.equal(blairCookie, `${blairBody.cookie.name}=${blairBody.cookie.value}`);
  assert.equal(field(await text(await browser('/', { cookie: blairCookie })), 'user'), 'Blair Local');
  // A manual role override applies to this browser session only.
  const override = await api('/sign-in', { contactId: 'blair', roles: ['Member'] });
  const overrideCookie = override.headers.get('set-cookie').split(';')[0];
  assert.equal((await override.json()).roleSource, 'override');
  assert.equal((await browser('/members/', { cookie: overrideCookie })).status, 200);
  assert.equal((await browser('/members/', { cookie: blairCookie })).status, 403);
  const out = await api('/sign-out', {}, { cookie: overrideCookie });
  assert.equal((await out.json()).signedIn, false);
  assert.equal((await browser('/members/', { cookie: out.headers.get('set-cookie').split(';')[0] })).status, 302);
  // A membership session whose contact becomes inactive is anonymous.
  const snapshot = app.store.snapshot();
  snapshot.tables.contact.find((row) => row.contactid === 'alex').statecode = 1;
  await app.store.replaceState(snapshot);
  assert.equal(field(await text(await browser('/', { cookie })), 'user'), 'anonymous');
});

// @test-kind security+contract: the signed browser session ID distinguishes repeated sign-ins without changing existing tool cookies.
test('the browser session ID is minted on sign-in and retained by validated role changes', async (t) => {
  const { app, csrf, browser, signIn } = await simulator(t);
  const id = (cookie) => {
    const value = cookie.slice(cookie.indexOf('=') + 1).split('.')[0];
    return JSON.parse(Buffer.from(value, 'base64url')).sid;
  };
  const first = await signIn('alex');
  const second = await signIn('alex');
  assert.equal(first.response.status, 302);
  assert.equal(second.response.status, 302);
  const firstId = id(first.cookie);
  assert.ok(/^[0-9a-f]{32}$/.test(firstId ?? ''), 'HTTP sign-in must mint a private session ID');
  assert.ok(firstId !== id(second.cookie), 'a second sign-in for the same contact gets its own session ID');
  const update = (suffix, cookie, body) =>
    fetch(app.adminOrigin + '/__sim/api/session' + suffix, {
      method: 'POST',
      headers: { cookie, origin: app.adminOrigin, 'content-type': 'application/json', 'x-sim-csrf': csrf },
      body: JSON.stringify(body),
    });
  const reissue = await update('/roles', first.cookie, { roles: ['Member'] });
  assert.equal(reissue.status, 200);
  const sessionBody = await reissue.json();
  assert.equal(Object.hasOwn(sessionBody, 'sessionId'), false);
  assert.equal(Object.hasOwn(sessionBody.cookie, 'sessionId'), false);
  const updatedCookie = reissue.headers.get('set-cookie').split(';')[0];
  assert.equal(updatedCookie, sessionBody.cookie.name + '=' + sessionBody.cookie.value);
  assert.ok(id(updatedCookie) === firstId, 'a role update retains the browser session ID');
  assert.equal((await browser('/members/', { cookie: updatedCookie })).status, 200);

  const signedOut = await update('/sign-out', updatedCookie, {});
  assert.equal(signedOut.status, 200);
  assert.equal(id(signedOut.headers.get('set-cookie').split(';')[0]), undefined);
  const embedded = app.signIn('alex');
  assert.equal(id(embedded.cookieHeader), undefined);
  assert.equal((await browser('/members/', { cookie: embedded.cookieHeader })).status, 200);
});

// @test-kind security: an explicitly bounded application cookie must lose portal access when its signed deadline passes.
test('configured fixed application session expiry survives a web-role change', async (t) => {
  const clock = fixedClock();
  const state = initialState();
  state.simulator.identityScope = 'configured';
  const settings = [
    '- adx_sitesettingid: absolute\n  adx_name: Authentication/ApplicationCookie/ExpireTimeSpan\n  adx_value: "00:00:10"',
    '- adx_sitesettingid: sliding\n  adx_name: Authentication/ApplicationCookie/SlidingExpiration\n  adx_value: "false"',
  ];
  const { app, browser, csrf, signIn } = await simulator(t, state, { clock, settings });
  const { response, cookie } = await signIn('alex', '/members/');
  assert.equal(response.status, 302);
  assert.equal((await browser('/members/', { cookie })).status, 200);

  clock.advance(9999);
  const update = await fetch(app.adminOrigin + '/__sim/api/session/roles', {
    method: 'POST',
    headers: { cookie, origin: app.adminOrigin, 'content-type': 'application/json', 'x-sim-csrf': csrf },
    body: JSON.stringify({ roles: ['Member'] }),
  });
  assert.equal(update.status, 200);
  const updated = (await update.json()).cookie;
  const updatedCookie = `${updated.name}=${updated.value}`;
  assert.equal(update.headers.get('set-cookie').split(';')[0], updatedCookie);
  assert.equal((await browser('/members/', { cookie: updatedCookie })).status, 200);

  clock.advance(1);
  assert.equal((await browser('/members/', { cookie })).status, 302, 'original application session expires');
  assert.equal((await browser('/members/', { cookie: updatedCookie })).status, 302);
  assert.equal(field(await text(await browser('/', { cookie: updatedCookie })), 'user'), 'anonymous');
  assert.equal((await browser('/members/')).status, 200, 'cookie-less tooling still uses its configured identity');
  assert.equal((await browser('/members/', { cookie: (await signIn('alex', '/', cookie)).cookie })).status, 200);
});

// @test-kind security+contract: clock-bound browser renewal preserves the paired owner and never revives a rejected session.
test('explicit sliding sessions renew strictly after halfway and keep their paired browser token', async (t) => {
  const clock = fixedClock();
  const settings = [
    '- adx_sitesettingid: absolute\n  adx_name: Authentication/ApplicationCookie/ExpireTimeSpan\n  adx_value: "00:00:10"',
    '- adx_sitesettingid: sliding\n  adx_name: Authentication/ApplicationCookie/SlidingExpiration\n  adx_value: "true"',
  ];
  const { app, browser, csrf } = await simulator(t, initialState(), {
    clock,
    settings,
    identityProvider: { pairedBrowserTokens: true },
  });
  const name = authCookieName(new URL(app.url).port);
  const applicationCookie = (response) =>
    response.headers.getSetCookie().find((cookie) => cookie.startsWith(name + '='));
  const signIn = async () => {
    const response = await fetch(app.adminOrigin + '/__sim/api/session/sign-in', {
      method: 'POST',
      headers: { origin: app.adminOrigin, 'content-type': 'application/json', 'x-sim-csrf': csrf },
      body: JSON.stringify({ contactId: 'alex' }),
    });
    assert.equal(response.status, 200);
    const issued = applicationCookie(response);
    assert.ok(issued && !/Max-Age|Expires=/i.test(issued), 'the application cookie remains a browser session cookie');
    await response.json();
    return issued.split(';')[0];
  };
  const token = async (response) => /value="([0-9a-f]{64})"/.exec(await response.text())?.[1];
  const original = await signIn();
  const expired = await signIn();
  const legacy = app.signIn('alex').cookieHeader;
  const firstLayout = await browser('/_layout/tokenhtml', { cookie: original });
  const firstToken = await token(firstLayout);
  assert.ok(firstToken);
  const binding = firstLayout.headers
    .getSetCookie()
    .find((cookie) => cookie.includes('-request-binding-'))
    ?.split(';')[0];
  assert.ok(binding);
  const combined = (session) => session + '; ' + binding;
  clock.advance(5000);
  const middle = await browser('/members/', { cookie: combined(original) });
  assert.equal(middle.status, 200);
  assert.equal(applicationCookie(middle), undefined);
  await middle.text();

  clock.advance(1);
  const head = await browser('/members/', { method: 'HEAD', cookie: combined(original) });
  assert.equal(head.status, 200);
  assert.equal(applicationCookie(head), undefined);
  const layout = await browser('/_layout/tokenhtml', { cookie: combined(original) });
  const renewed = applicationCookie(layout)?.split(';')[0];
  assert.ok(renewed, 'browser response after halfway reissues the application cookie');
  assert.ok(layout.headers.getSetCookie().some((cookie) => cookie.startsWith('__RequestVerificationToken=')));
  assert.ok((await token(layout)) === firstToken, 'the request token keeps its authenticated owner');
  const document = await browser('/members/', { cookie: combined(original) });
  assert.equal(document.status, 200);
  assert.ok(applicationCookie(document)?.split(';')[0] === renewed, 'portal documents also renew the original ticket');
  await document.text();
  const nextLayout = await browser('/_layout/tokenhtml', { cookie: combined(renewed) });
  assert.ok((await token(nextLayout)) === firstToken, 'the renewed cookie preserves the paired owner');
  assert.equal(applicationCookie(nextLayout), undefined);

  clock.advance(4999);
  const stale = await browser('/members/', { cookie: combined(expired) });
  assert.equal(stale.status, 302);
  assert.equal(applicationCookie(stale), undefined);
  const accepted = await browser('/members/', { cookie: combined(renewed) });
  assert.equal(accepted.status, 200);
  assert.equal(applicationCookie(accepted), undefined);
  await accepted.text();
  const tooling = await browser('/members/', { cookie: legacy });
  assert.equal(tooling.status, 200);
  assert.equal(applicationCookie(tooling), undefined);
  await tooling.text();
  const last = renewed.at(-1);
  const damaged = renewed.slice(0, -1) + (last === 'a' ? 'b' : 'a');
  const invalid = await browser('/members/', { cookie: combined(damaged) });
  assert.equal(invalid.status, 302);
  assert.equal(applicationCookie(invalid), undefined);

  clock.advance(2);
  const logout = await browser('/Account/Login/LogOff', { cookie: combined(renewed) });
  assert.equal(logout.status, 302);
  assert.equal(logout.headers.getSetCookie().filter((cookie) => cookie.startsWith(name + '=')).length, 1);
  const signedOut = applicationCookie(logout).split(';')[0];
  assert.equal((await browser('/members/', { cookie: combined(signedOut) })).status, 302);
  clock.advance(4999);
  const timedOut = await browser('/members/', { cookie: combined(renewed) });
  assert.equal(timedOut.status, 302);
  assert.equal(applicationCookie(timedOut), undefined);
});

// @test-kind security: renewal re-signs the original identity and window and requires the currently enabled sliding setting.
test('sliding renewal retains the signed provider, credential stamp and role override', () => {
  const clock = fixedClock();
  let policy = { duration: 10_000, sliding: true };
  const sessions = createAuthSessions({ clock: clock.now, lifetime: () => policy, identifyIssuedSessions: true });
  const claims = {
    contactId: 'alex',
    provider: 'fixture-provider',
    credentialStamp: 'fixture-stamp',
    roles: ['Member'],
  };
  const original = sessions.read(sessions.cookie(claims).split(';')[0]);
  clock.advance(5001);
  policy = { duration: 60_000, sliding: false };
  assert.equal(sessions.renewalCookie(original), null);
  policy = { duration: 60_000, sliding: true };
  const renewed = sessions.read(sessions.renewalCookie(original).split(';')[0]);
  assert.deepEqual(renewed, {
    ...claims,
    sessionId: original.sessionId,
    issuedAt: clock.now(),
    expiresAt: clock.now() + 10_000,
  });
});

test('simulator.identityScope configured (alias all-requests) gives cookie-less portal requests the configured identity', async (t) => {
  for (const scope of ['configured', 'all-requests']) {
    const initial = initialState();
    initial.simulator.identityScope = scope;
    const { app } = await simulator(t, initial);
    const members = await fetch(app.url + '/members/', { redirect: 'manual' });
    assert.equal(members.status, 200, scope);
    assert.equal(field(await members.text(), 'user'), 'Alex Local', scope);
  }
});

test('contact sign-ins share one persona snapshot and follow changes to active contacts', async (t) => {
  const { app } = await simulator(t);
  const snapshot = t.mock.method(app.store, 'snapshot');
  for (const id of ['alex', 'blair']) {
    assert.equal(app.signIn(id).identity.contactId, id);
    assert.equal(app.signIn(` {${id.toUpperCase()}} `).identity.contactId, id);
  }
  assert.throws(() => app.signIn('carol'), { code: 'PERSONA_CONTACT_UNAVAILABLE' });
  const reports = snapshot.mock.calls.filter(({ arguments: [projection] }) =>
    projection?.sections?.some((section) => section === 'personaCatalog' || section === 'presets'),
  );
  assert.equal(reports.length, 1);
  snapshot.mock.restore();

  const changed = app.store.snapshot();
  changed.tables.contact.find((row) => row.contactid === 'alex').statecode = 1;
  changed.tables.contact.find((row) => row.contactid === 'carol').statecode = 0;
  await app.store.replaceState(changed);
  assert.throws(() => app.signIn('alex'), { code: 'PERSONA_CONTACT_UNAVAILABLE' });
  assert.equal(app.signIn('carol').identity.contactId, 'carol');
});

test('simulator.signIn and the shared helper give tools a session; admin operations keep the configured persona', async (t) => {
  const { app } = await simulator(t);
  const signed = app.signIn('alex');
  assert.match(signed.cookieHeader, new RegExp(`^${authCookieName(new URL(app.url).port)}=[^;\\s]+$`));
  assert.deepEqual(
    {
      signedIn: signed.identity.signedIn,
      contactId: signed.identity.contactId,
      name: signed.identity.name,
      accountId: signed.identity.accountId,
      member: signed.identity.roles.includes('Member'),
    },
    { signedIn: true, contactId: 'alex', name: 'Alex Local', accountId: 'helios', member: true },
  );
  assert.equal(
    field(await (await fetch(app.url + '/members/', { headers: { cookie: signed.cookieHeader } })).text(), 'user'),
    'Alex Local',
  );
  assert.deepEqual(signInHeaders(app, 'alex'), { cookie: app.signIn('alex').cookieHeader });
  // signInContext sends the administration token of the handle: the one a state report names, read without the copy
  // of the whole state that such a report is.
  assert.equal(app.csrf, app.state().csrf);
  const copies = t.mock.method(app.store, 'snapshot');
  const sent = [];
  const context = {
    request: {
      post: async (url, { headers, data }) => {
        sent.push(headers);
        const response = await fetch(url, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(data),
        });
        const text = await response.text();
        return {
          ok: () => response.ok,
          status: () => response.status,
          text: async () => text,
          json: () => JSON.parse(text),
        };
      },
    },
  };
  const session = await signInContext(context, app, 'alex');
  assert.deepEqual([session.signedIn, session.contactId], [true, 'alex']);
  assert.deepEqual(sent, [{ 'x-sim-csrf': app.csrf }]);
  assert.equal(copies.mock.calls.filter(({ arguments: [projection] }) => projection === undefined).length, 0);
  copies.mock.restore();
  // A handle that names no token of its own is asked for its state, as before.
  const reported = { url: app.url, state: () => ({ csrf: app.csrf }) };
  assert.equal((await signInContext(context, reported, 'alex')).contactId, 'alex');
  assert.throws(
    () => app.signIn('nobody'),
    (error) => error.status === 404 && error.code === 'PERSONA_CONTACT_UNAVAILABLE',
  );
  assert.throws(
    () => app.signIn('carol'),
    (error) => error.status === 404,
  );
  assert.throws(() => app.signIn(''), /contactId must be a local contact ID/);
  assert.throws(() => app.signIn('alex', { roles: 'Member' }), /roles must be an array/);
  // A manual role override needs no contact record.
  const override = app.signIn('zed', { roles: ['Member'] });
  assert.equal(override.identity.roleSource, 'override');
  assert.equal(
    (await fetch(app.url + '/members/', { headers: { cookie: override.cookieHeader }, redirect: 'manual' })).status,
    200,
  );
  // /_sim/api administration requests use the configured persona.
  const status = await (await fetch(app.url + '/__sim/api/status')).json();
  assert.equal(status.identity.contactId, 'alex');
});

// A browser of the test runtime with a cookie jar: its binding, session and anti-forgery cookies follow its requests.
function browserJar(browser) {
  const jar = new Map();
  const request = async (target, init = {}) => {
    const response = await browser(target, {
      ...init,
      cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ') || undefined,
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      jar.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1));
    }
    return response;
  };
  const token = async () => formToken(await (await request('/_layout/tokenhtml')).text());
  return { jar, request, token };
}

// @test-kind security+observation: hosted session F4 (paqvilo-developer hosted-f4 swap runs a and b): each browser's token is refused in another browser (both directions) and after LogOff, each with its own 401 90040107 text, a token is reusable, reads ignore it, and the anti-forgery cookie is a SameSite=Lax session cookie.
test('request tokens pair with one browser and its sign-in by default', async (t) => {
  const { browser } = await simulator(t);
  const signedIn = async () => {
    const visitor = browserJar(browser);
    const signIn = await visitor.request('/SignIn', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        contactId: 'alex',
        ReturnUrl: '/',
        __RequestVerificationToken: await visitor.token(),
      }),
    });
    assert.equal(signIn.status, 302);
    return visitor;
  };
  const first = await signedIn();
  const second = await signedIn();
  const layout = await first.request('/_layout/tokenhtml');
  const cookies = layout.headers.getSetCookie();
  assert.ok(
    cookies.some((cookie) =>
      /^__RequestVerificationToken=[^;]+; path=\/; secure; HttpOnly; SameSite=Lax$/.test(cookie),
    ),
  );
  const firstToken = formToken(await layout.text());
  const secondToken = await second.token();
  assert.notEqual(firstToken, secondToken);
  const write = (visitor, token) =>
    visitor.request('/_api/sample_items', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { __requestverificationtoken: token } : {}) },
      body: JSON.stringify({ sample_name: 'Invented' }),
    });
  const refusal = async (response) => {
    assert.equal(response.status, 401);
    const { error } = await response.json();
    assert.equal(error.code, '90040107');
    return error.message;
  };
  // An accepted token, also when reused, reaches the table permission check (Member may only read).
  for (let attempt = 0; attempt < 2; attempt++) assert.equal((await write(first, firstToken)).status, 403);
  assert.equal((await write(second, secondToken)).status, 403);
  for (const [visitor, token] of [
    [first, secondToken],
    [second, firstToken],
  ])
    assert.equal(
      await refusal(await write(visitor, token)),
      'Request validation failed : The anti-forgery cookie token and form field token do not match.',
    );
  assert.equal(
    await refusal(await write(first)),
    'Request validation failed : The required anti-forgery form field "__RequestVerificationToken" is not present.',
  );
  assert.match(
    await refusal(await write(first, firstToken.slice(0, 32))),
    /^Request validation failed : The anti-forgery token could not be decrypted\./,
  );
  // A read ignores the token.
  const read = await first.request('/_api/sample_items?$select=sample_name', {
    headers: { __requestverificationtoken: secondToken },
  });
  assert.equal(read.status, 200);
  await read.arrayBuffer();
  const logOff = await first.request('/Account/Login/LogOff');
  assert.equal(logOff.status, 302);
  assert.equal(logOff.headers.get('location'), '/');
  assert.equal(
    await refusal(await write(first, firstToken)),
    'Request validation failed : The provided anti-forgery token was meant for a different claims-based user than the current user.',
  );
  // The binding is a browser-session cookie.
  const binding = [...first.jar.keys()].find((cookie) => cookie.includes('-request-binding-'));
  assert.ok(binding);
});

// @test-kind observation: hosted session F4 (paqvilo-developer hosted-f4 accounts cookies and renewal runs a and b): without lifetime settings the application cookie is a browser-session cookie with a 24-hour sliding lifetime, and a portal Web API read alone renews it after half its lifetime, as a page load does.
test('the default application cookie lifetime is 24 hours sliding and a portal Web API read renews it', async (t) => {
  const clock = fixedClock();
  const { browser, signIn } = await simulator(t, initialState(), { clock });
  const { response, cookie } = await signIn('alex', '/members/');
  assert.doesNotMatch(response.headers.get('set-cookie'), /Expires|Max-Age/i, 'persistent only with remember-me');
  const name = cookie.split('=')[0];
  const renewal = (answer) => answer.headers.getSetCookie().find((line) => line.startsWith(name + '='));
  const day = 24 * 60 * 60 * 1000;
  clock.advance(day / 2 - 1);
  const early = await browser('/_api/sample_items?$select=sample_name', { cookie });
  assert.equal(early.status, 200);
  assert.equal(renewal(early), undefined, 'no renewal before half the lifetime');
  await early.arrayBuffer();
  clock.advance(2);
  const read = await browser('/_api/sample_items?$select=sample_name', { cookie });
  assert.equal(read.status, 200);
  const renewed = renewal(read)?.split(';')[0];
  assert.ok(renewed, 'the Web API read renews the application cookie');
  await read.arrayBuffer();
  clock.advance(day / 2);
  assert.equal((await browser('/members/', { cookie })).status, 302, 'the original cookie ends after 24 hours');
  const members = await browser('/members/', { cookie: renewed });
  assert.equal(members.status, 200, 'the renewed cookie slides');
  await members.arrayBuffer();
});

// @test-kind security+observation: Microsoft.Owin cookie chunking as hosted session F4 sent it (paqvilo-developer hosted-f4 accounts cookies runs a and b: name=chunks:2, C1 of 4021 characters, every part with the cookie's attributes); a missing or altered chunk is no session.
test('an application cookie longer than a cookie is sent and read in chunks', () => {
  const sessions = createAuthSessions({ secret: Buffer.from('fixed secret for chunking'), name: 'invented-auth' });
  const roles = Array.from({ length: 150 }, (_, index) => `Invented role ${String(index).padStart(3, '0')} name`);
  const headers = sessions.cookie({ contactId: 'alex', roles });
  assert.ok(Array.isArray(headers));
  const [main, ...chunks] = headers;
  assert.equal(main, `invented-auth=chunks:${chunks.length}; Path=/; HttpOnly; SameSite=Lax`);
  const size = 4050 - 'invented-auth='.length - 3;
  chunks.forEach((line, index) => {
    assert.ok(line.startsWith(`invented-authC${index + 1}=`));
    assert.ok(line.endsWith('; Path=/; HttpOnly; SameSite=Lax'));
    const value = line.split(';')[0].slice(line.indexOf('=') + 1);
    if (index < chunks.length - 1) assert.equal(value.length, size);
    else assert.ok(value.length <= size);
  });
  assert.deepEqual(sessions.read(cookieRequestHeader(headers)), { contactId: 'alex', roles });
  assert.equal(sessions.read(cookieRequestHeader(headers.slice(0, -1))), null, 'a missing chunk');
  const altered = [...headers];
  altered[1] = altered[1].replace(/=(.)/, (_match, first) => '=' + (first === 'a' ? 'b' : 'a'));
  assert.equal(sessions.read(cookieRequestHeader(altered)), null, 'an altered chunk');
  assert.equal(typeof sessions.cookie({ contactId: 'alex', roles: roles.slice(0, 3) }), 'string');
});
