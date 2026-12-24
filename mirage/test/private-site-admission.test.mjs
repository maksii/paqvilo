// @test-kind security+contract: the local private-site admission gate protects portal surfaces independently of portal web roles and contact sign-in.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { choose, client, initialState, postBack, simulator, startSignIn } from './support/external-sign-in.mjs';

const ENTRA_AUTHORITY = 'https://login.windows.net/0f0f0f0f-1111-4222-8333-444444444444/';
const ENTRA = [
  ['Authentication/Registration/AzureADLoginEnabled', 'true'],
  ['Authentication/OpenIdConnect/AzureAD/Authority', ENTRA_AUTHORITY],
];
const observed = { siteVisibility: 'private', evidence: 'Synthetic private-site fixture' };
const navigation = { headers: { accept: 'text/html' } };
const SCRIPT = { 'x-requested-with': 'XMLHttpRequest' };
const NO_CACHE = ['no-cache, no-store, must-revalidate', 'no-cache', '-1'];
// The only cookies a refusal may set: the sign-in's nonce and the visitor's zone code, no session of any kind.
const ALLOWED_COOKIES = /^(?:OpenIdConnect\.nonce\.|timeZoneCode=)/;

/** The answer has no body, no content type and no cookie of a session. */
async function assertNothingOfTheSite(answer, message) {
  assert.equal(await answer.text(), '', message);
  assert.equal(answer.headers.get('content-type'), null, message);
  for (const cookie of answer.headers.getSetCookie()) assert.match(cookie, ALLOWED_COOKIES, message);
}
async function assertSentToSignIn(answer, idp, message) {
  assert.equal(answer.status, 302, message);
  const location = new URL(answer.headers.get('location'));
  assert.deepEqual([location.origin, location.pathname], [idp.origin, '/azuread/oauth2/authorize'], message);
  await assertNothingOfTheSite(answer, message);
}

test('private-site admission uses a separate local Entra session and only its approved active identities', async (t) => {
  const { app, idp } = await simulator(t, ENTRA, initialState(), {
    observed,
    identityProvider: { privateSiteContactIds: ['alex'] },
  });
  const browser = client(app);
  for (const route of ['/', '/_api/contacts']) await assertSentToSignIn(await browser.request(route), idp, route);
  // Recorded 2026-12-24 on two Power Pages sites, three runs that agree: /resource/ is refused like a page, and the
  // anti-forgery fragment is answered without admission to a visitor without a cookie. Both were a local 401 here before.
  await assertSentToSignIn(await browser.request('/resource/powerappsportal/img/Lock.png'), idp);
  assert.equal((await client(app).request('/_layout/tokenhtml')).status, 200);
  const contactSession = app.signIn('alex');
  await assertSentToSignIn(await browser.request('/', { headers: { cookie: contactSession.cookieHeader } }), idp);

  const blocked = client(app);
  const blockedChallenge = await blocked.request('/', navigation);
  assert.equal(blockedChallenge.status, 302);
  const blockedReply = await choose(blocked, blockedChallenge.headers.get('location'), { contactId: 'blair' });
  const refusal = await postBack(blocked, blockedReply, idp.origin);
  assert.equal(refusal.status, 403);
  assert.equal((await refusal.json()).error.code, 'PRIVATE_SITE_ACCESS_DENIED');
  await assertSentToSignIn(await blocked.request('/'), idp);

  const challenge = await browser.request('/', navigation);
  assert.equal(challenge.status, 302);
  const location = new URL(challenge.headers.get('location'));
  assert.equal(location.origin, idp.origin);
  assert.equal(location.pathname, '/azuread/oauth2/authorize');
  const reply = await choose(browser, location.href, { contactId: 'alex' });
  const admitted = await postBack(browser, reply, idp.origin);
  assert.equal(admitted.status, 302);
  assert.equal(admitted.headers.get('x-sim-route'), 'private-site-admission');
  assert.equal(admitted.headers.get('location'), '/');
  assert.ok(admitted.headers.getSetCookie().some((value) => /-site-access=/.test(value)));
  const home = await browser.request('/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /id="user">anonymous<\/p>/);
  assert.notEqual((await browser.request('/members/')).status, 200, 'page rules still require the portal contact role');
  assert.equal(app.store.tableRows('adx_externalidentity').length, 0, 'admission never provisions portal identities');

  await app.store.update('contact', 'alex', { statecode: 1 }, { admin: true });
  await assertSentToSignIn(await browser.request('/'), idp, 'an inactive fixture contact loses admission');
});

// @test-kind observation: hosted private site, 2026-12-22, two equal runs: a refused path answers 500 before the sign-in, a refused query only after it. HEAD takes the status of GET (not recorded).
test('a private site refuses a path before the sign-in and a query after it', async (t) => {
  const { app } = await simulator(t, ENTRA, initialState(), {
    observed,
    identityProvider: { privateSiteContactIds: ['alex'] },
  });
  const browser = client(app);
  for (const method of ['GET', 'HEAD'])
    for (const path of ['/a%26b/', '/a&b/', '/a%3Cb/', '/a%3Eb/']) {
      const answer = await browser.request(path, { ...navigation, method });
      assert.equal(answer.status, 500, `${method} ${path}`);
      assert.doesNotMatch(await answer.text(), /id="user"|a&b/);
    }
  const query = await browser.request('/?q=%3Cb', navigation);
  assert.equal(query.status, 302);
  assert.equal(new URL(query.headers.get('location')).pathname, '/azuread/oauth2/authorize');
});

test('first private admission can choose an identity while ordinary portal sign-in keeps a silent prompt', async (t) => {
  const settings = [...ENTRA, ['Authentication/OpenIdConnect/AzureAD/Prompt', 'none']];
  const { app, idp } = await simulator(t, settings, initialState(), {
    observed,
    identityProvider: { privateSiteContactIds: ['alex'] },
  });
  const browser = client(app);
  const challenge = await browser.request('/', navigation);
  assert.equal(challenge.status, 302);
  const authorize = new URL(challenge.headers.get('location'));
  assert.equal(authorize.origin, idp.origin);
  const chooser = await browser.request(authorize.href, { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(chooser.status, 200);
  assert.ok((await chooser.text()).includes('data-contact-id="alex"'), 'the first visit must show the local chooser');
  assert.equal(authorize.searchParams.has('prompt'), false);
  const reply = await choose(browser, authorize.href, { contactId: 'alex' });
  const admitted = await postBack(browser, reply, idp.origin);
  assert.equal(admitted.status, 302);
  assert.equal(admitted.headers.get('x-sim-route'), 'private-site-admission');
  assert.equal((await browser.request('/')).status, 200);

  const ordinary = await startSignIn(browser, { provider: ENTRA_AUTHORITY });
  const portalAuthorize = new URL(ordinary.headers.get('location'));
  assert.equal(portalAuthorize.origin, idp.origin);
  assert.equal(portalAuthorize.searchParams.get('prompt'), 'none');
});

test('the private banner alone reports missing local admission configuration', async (t) => {
  const { app } = await simulator(t, ENTRA, initialState(), { observed });
  const browser = client(app);
  const status = await (await browser.request('/_sim/api/status')).json();
  assert.equal(status.diagnostics.byCode.PRIVATE_SITE_ADMISSION_UNCONFIGURED, 1);
  const home = await browser.request('/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /id="privateModeText"/);
});

// @test-kind contract: Mirage's own warning; that a private site does not work without Microsoft Entra authentication is https://learn.microsoft.com/power-pages/security/site-visibility (Known issues)
test('a private site whose Entra sign-in is off refuses every visit and names the settings to change', async (t) => {
  const count = async (app) =>
    (await (await client(app).request('/_sim/api/status')).json()).diagnostics.byCode
      .PRIVATE_SITE_ADMISSION_NO_PROVIDER;
  const authority = ENTRA[1];
  for (const [name, settings] of [
    ['no settings', []],
    ['only SAML 2.0', [['Authentication/SAML2/Partner/AuthenticationType', 'urn:invented:partner']]],
    ['Entra off', [['Authentication/Registration/AzureADLoginEnabled', 'false'], authority]],
    ['external sign-in off', [['Authentication/Registration/ExternalLoginEnabled', 'false'], authority]],
  ]) {
    const { app, close } = await simulator(t, settings, initialState(), {
      observed,
      identityProvider: { privateSiteContactIds: ['alex'] },
    });
    const answer = await client(app).request('/', navigation);
    assert.equal(answer.status, 401, name);
    assert.equal((await answer.json()).error.code, 'PRIVATE_SITE_ACCESS_REQUIRED', name);
    const scripted = await client(app).request('/', { headers: SCRIPT });
    assert.equal(scripted.status, 401, name);
    assert.equal((await scripted.json()).error.code, 'PRIVATE_SITE_ACCESS_REQUIRED', name);
    assert.equal(await count(app), 1, name);
    const { diagnostics } = await (await fetch(`${app.adminOrigin}/__sim/api/diagnostics`)).json();
    const { message } = diagnostics.find((item) => item.code === 'PRIVATE_SITE_ADMISSION_NO_PROVIDER');
    for (const setting of ['AzureADLoginEnabled', 'OpenIdConnect/AzureAD/Authority', 'ExternalLoginEnabled'])
      assert.ok(message.includes(setting), setting);
    await close();
  }
  for (const options of [{ observed, identityProvider: { privateSiteContactIds: ['alex'] } }, { observed }, {}]) {
    const { app, close } = await simulator(t, options.identityProvider ? ENTRA : [], initialState(), options);
    assert.equal(await count(app), undefined);
    await close();
  }
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs of every offset: a private site answers an anonymous request with the zone cookies with 302 to the sign-in, and the cookie timeZoneCode comes with it
test('the sign-in redirect of a private site carries the zone code of the browser', async (t) => {
  const { app } = await simulator(t, ENTRA, initialState(), {
    observed,
    identityProvider: { privateSiteContactIds: ['alex'] },
  });
  const browser = client(app);
  const cookie = 'timezoneoffset=-120; isDSTSupport=true; isDSTObserved=false';
  const challenge = await browser.request('/', { headers: { ...navigation.headers, cookie } });
  assert.equal(challenge.status, 302);
  const given = challenge.headers.getSetCookie().filter((value) => value.startsWith('timeZoneCode='));
  assert.deepEqual(given, ['timeZoneCode=130; path=/; secure; HttpOnly; SameSite=Lax']);
});

const WEB_API = [
  ['Webapi/contact/enabled', 'true'],
  ['Webapi/contact/fields', 'contactid,fullname'],
];
const THEME = {
  'web-files/theme.webfile.yml':
    'adx_webfileid: theme\nadx_name: theme.css\nadx_partialurl: theme.css\nadx_parentpageid: home\nfilename: theme.css\nmimetype: text/css',
  'web-files/theme.css': 'body{color:navy}',
};
const SITE_REQUESTS = [
  ['GET', '/'],
  ['GET', '/theme.css'],
  ['POST', '/'],
];
const API_REQUESTS = [
  ['GET', '/_api/contacts'],
  ['POST', '/_api/contacts'],
];

/** A private site with a web file and a writable table, and visitors that hold no admission. */
async function visitors(t, options = {}) {
  const clock = fixedClock(Date.parse('2026-04-01T08:00:00.000Z'));
  const state = initialState();
  state.settings = { permissionMode: 'permissive' };
  state.simulator.endpoints = options.endpoints ?? [];
  const { app, idp } = await simulator(t, [...ENTRA, ...WEB_API], state, {
    clock,
    files: { ...THEME, ...options.files },
    observed: { ...observed, ...options.observed },
    identityProvider: { privateSiteContactIds: ['alex'] },
  });
  const admitted = client(app);
  const challenge = await admitted.request('/', navigation);
  await postBack(
    admitted,
    await choose(admitted, challenge.headers.get('location'), { contactId: 'alex' }),
    idp.origin,
  );
  const token = await admitted.token();
  const write = (headers = {}) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', __RequestVerificationToken: token, ...headers },
    body: JSON.stringify({ fullname: 'Written Contact' }),
  });
  const contacts = () => structuredClone(app.store.snapshot().tables.contact);
  // The admitted browser proves that each address has something to give and that the write works.
  assert.match(await (await admitted.request('/theme.css')).text(), /^body\{color:navy\}/);
  assert.ok((await (await admitted.request('/_api/contacts')).text()).includes('Alex Local'));
  const before = contacts().length;
  assert.equal((await admitted.request('/_api/contacts', write())).status, 204);
  assert.equal(contacts().length, before + 1);

  const session = [...admitted.jar].find(([name]) => name.endsWith('-site-access'));
  const held = [...admitted.jar].map(([name, value]) => `${name}=${value}`).join('; ');
  const cookies = {
    none: '',
    unknown: `${session[0]}=invented`,
    'portal session only': app.signIn('alex').cookieHeader,
    ended: held,
  };
  clock.advance(24 * 60 * 60 * 1000);
  return { app, idp, write, contacts, cookies, admission: session };
}

const only = (site, cookies) => ({ ...site, cookies });
const withoutCookie = (site) => only(site, { none: '' });
const SITE_COOKIES = 'Dynamics365PortalAnalytics=invented; ARRAffinity=invented; ARRAffinitySameSite=invented';
const sessionOf = (site, roles) => site.app.signIn('alex', { roles }).cookieHeader;
/** The admission cookie of the site with another value. */
const admissionAs = (site, change) => `${site.admission[0]}=${change(site.admission[1])}`;
const half = (value) => value.slice(0, Math.floor(value.length / 2));

/** The recorded visitors with cookies and no valid admission. */
async function recordedVisitors(site) {
  const stranger = client(site.app);
  for (const route of ['/', '/_layout/tokenhtml']) await stranger.request(route);
  const own = [...stranger.jar].map(([name, value]) => `${name}=${value}`).join('; ');
  assert.match(own, /OpenIdConnect\.nonce\..*__RequestVerificationToken=/);
  const session = sessionOf(site, ['Administrators']);
  return only(site, {
    'ended admission, cut to half': `${admissionAs(site, half)}; ${SITE_COOKIES}`,
    'never admitted': `${own}; ${SITE_COOKIES}`,
    'signed-in administrator': `${session}; __RequestVerificationToken=invented; adxPreviewUnpublishedEntities=true; ${SITE_COOKIES}`,
  });
}

/** Visitors with cookies and no valid admission that are not recorded at the three addresses. */
function otherVisitors(site) {
  const { none: _none, ...cookies } = site.cookies; // NOSONAR: binding is excluded from the rest object
  const administrator = sessionOf(site, ['Administrators']);
  const changed = (value) => value.slice(0, -1) + (value.endsWith('A') ? 'E' : 'A');
  return only(site, {
    ...cookies,
    'changed admission of full length': admissionAs(site, changed),
    'signed-in contact with another role': sessionOf(site, ['Member']),
    'administrator with a changed session': changed(administrator),
    'administrator with a cut session': half(administrator),
    'administrator and an ended admission': `${administrator}; ${admissionAs(site, half)}`,
    'ended admission and the preview cookie': `${admissionAs(site, half)}; adxPreviewUnpublishedEntities=true`,
    'a cookie of a page': 'theme=dark',
    'the cookies of the site and one of a page': `${SITE_COOKIES}; theme=dark`,
    'no readable cookie': 'invented',
  });
}

/** Each request of each visitor without admission, with `headers` added; nothing is written. */
async function unadmitted(site, requests, headers, check) {
  const rows = site.contacts();
  for (const [visitor, cookie] of Object.entries(site.cookies))
    for (const [method, route] of requests) {
      const reads = ['GET', 'HEAD', 'OPTIONS'].includes(method);
      const init = reads ? { method, headers: { ...headers } } : { ...site.write(headers), method };
      if (cookie) init.headers.cookie = cookie;
      const answer = await client(site.app).request(route, init);
      await check(answer, `${visitor}: ${method} ${route} ${JSON.stringify(headers)}`, route);
    }
  assert.deepEqual(site.contacts(), rows);
}

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: without X-Requested-With a private site answers GET and POST of a page, a web file and the Web API with 302 to the sign-in, whatever Accept says, without content type or body; restated on an invented site, with an unknown and an ended admission session treated as none
test('a private site sends every recorded request without X-Requested-With to the sign-in and gives nothing', async (t) => {
  const site = await visitors(t);
  for (const accept of [{ accept: 'text/html' }, { accept: 'application/json' }, { accept: '*/*' }, {}])
    await unadmitted(site, [...SITE_REQUESTS, ...API_REQUESTS], accept, (answer, message) =>
      assertSentToSignIn(answer, site.idp, message),
    );
});

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: with X-Requested-With XMLHttpRequest a page and a web file answer 200 and the Web API 401, without body or content type and not cached; X-Responded-JSON was read on the home page only and is not on the Web API
test('a private site answers a script with an empty 200, or 401 on the Web API, and gives nothing', async (t) => {
  const site = await visitors(t);
  const cached = (answer) => ['cache-control', 'pragma', 'expires'].map((name) => answer.headers.get(name));
  const signIn = `${site.app.url}/SignIn?ReturnUrl=`;
  for (const accept of ['*/*', 'application/json', 'text/html']) {
    const headers = { accept, ...SCRIPT };
    await unadmitted(site, SITE_REQUESTS, headers, async (answer, message, route) => {
      assert.equal(answer.status, 200, message);
      const responded = answer.headers.get('x-responded-json');
      const location = signIn + encodeURIComponent(route);
      assert.equal(responded, JSON.stringify({ status: 401, headers: { location } }).replaceAll('/', '\\/'), message);
      assert.deepEqual(cached(answer), NO_CACHE, message);
      await assertNothingOfTheSite(answer, message);
    });
    await unadmitted(site, API_REQUESTS, headers, async (answer, message) => {
      assert.equal(answer.status, 401, message);
      assert.equal(answer.headers.get('x-responded-json'), null, message);
      assert.equal(answer.headers.get('www-authenticate'), null, message);
      assert.deepEqual(cached(answer), NO_CACHE, message);
      await assertNothingOfTheSite(answer, message);
    });
  }
});

const cacheHeaders = (answer) => ['cache-control', 'pragma', 'expires'].map((name) => answer.headers.get(name));
/** The refusals of the recording: 302 to the sign-in, and for a script 401 on the Web API and an empty 200 elsewhere. */
async function assertRefused(site, answer, message, { script = false, api = false } = {}) {
  assert.deepEqual(cacheHeaders(answer), NO_CACHE, message);
  assert.equal(answer.headers.get('x-frame-options'), 'SAMEORIGIN', message);
  assert.ok(answer.headers.get('x-ms-request-id'), message);
  assert.ok(answer.headers.get('server-timing'), message);
  assert.equal(answer.headers.get('content-length'), '0', message);
  if (!script) {
    assert.equal(answer.headers.get('x-responded-json'), null, message);
    return assertSentToSignIn(answer, site.idp, message);
  }
  assert.equal(answer.status, api ? 401 : 200, message);
  assert.equal(answer.headers.has('x-responded-json'), !api, message);
  assert.deepEqual(answer.headers.getSetCookie(), [], message);
  return assertNothingOfTheSite(answer, message);
}
const isApi = (route) => route.startsWith('/_api/');

// @test-kind security+observation: recorded 2026-12-24 on two Power Pages sites, three runs that agree: a private site refuses HEAD, PUT, PATCH, DELETE, OPTIONS and TRACE as it refuses GET (TRACE without X-Requested-With only). Replaces the local 401 that stood here while these methods were not recorded
test('a private site refuses every method as it refuses GET', async (t) => {
  const site = await visitors(t);
  const requests = ['HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].flatMap((method) =>
    ['/', '/theme.css', '/_api/contacts(alex)'].map((route) => [method, route]),
  );
  await unadmitted(site, requests, {}, (answer, message) => assertRefused(site, answer, message));
  await unadmitted(site, requests, SCRIPT, (answer, message, route) =>
    assertRefused(site, answer, message, { script: true, api: isApi(route) }),
  );
  // fetch does not send TRACE.
  const traced = await new Promise((resolve, reject) => {
    http.request(site.app.url, { method: 'TRACE', agent: false }, resolve).on('error', reject).end();
  });
  traced.resume();
  assert.equal(traced.statusCode, 302);
  assert.equal(new URL(traced.headers.location).origin, site.idp.origin);
});

// @test-kind security+observation: recorded 2026-12-24 on two Power Pages sites, three runs that agree: only the exact value XMLHttpRequest makes a script; each of these values answers 302 as no header does. Replaces the local 401 that stood here while other values were not recorded
test('a private site takes another X-Requested-With for none', async (t) => {
  const site = await visitors(t);
  const values = ['xmlhttprequest', 'XMLHTTPREQUEST', 'fetch', 'com.contoso.app', '', 'XMLHttpRequest, XMLHttpRequest'];
  for (const value of values)
    await unadmitted(site, [...SITE_REQUESTS, ...API_REQUESTS], { 'x-requested-with': value }, (answer, message) =>
      assertRefused(site, answer, message),
    );
});

// @test-kind security+observation: recorded 2026-12-24 on two Power Pages sites, three runs that agree: the platform's own addresses are refused like a page; no exported page or file is needed for it
test('a private site refuses the addresses of the platform like a page', async (t) => {
  const site = await visitors(t);
  const requests = [
    ...['/_services/auth/publickey', '/_services/auth/authorize', '/_services/nothing', '/_portal/nothing'],
    ...['/_resources/nothing', '/_odata', '/resource/nothing', '/robots.txt', '/sitemap.xml', '/SignIn', '/register'],
    ...['/Account/Login/Login', '/Account/Login/Register', '/no-such-page/'],
  ].map((route) => ['GET', route]);
  requests.push(['POST', '/_services/auth/token']);
  await unadmitted(site, requests, {}, (answer, message) => assertRefused(site, answer, message));
  await unadmitted(site, requests, SCRIPT, (answer, message) => assertRefused(site, answer, message, { script: true }));
});

// @test-kind security+observation: recorded 2026-12-24 on two Power Pages sites, runs that agree: %5f counts as _ and _api is compared case-sensitively, whatever the method (/_API/ with GET, HEAD, POST, PUT, PATCH, DELETE and OPTIONS); the return URL is the path and query as sent, encoded once more
test('a private site knows the Web API by its decoded lower-case path', async (t) => {
  const site = await visitors(t);
  const spellings = ['/%5fapi/contacts', '/%5Fapi/contacts', '/_API/contacts'].map((route) => ['GET', route]);
  await unadmitted(site, spellings, {}, (answer, message) => assertRefused(site, answer, message));
  await unadmitted(site, spellings.slice(0, 2), SCRIPT, (answer, message) =>
    assertRefused(site, answer, message, { script: true, api: true }),
  );
  const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
  const pages = [
    ['/_API/contacts', '%2F_API%2Fcontacts', methods],
    ['/no-such-page/?a=1&b=two%20words', '%2Fno-such-page%2F%3Fa%3D1%26b%3Dtwo%2520words', ['GET']],
  ];
  for (const [route, returnUrl, sent] of pages) {
    const requests = sent.map((method) => [method, route]);
    await unadmitted(site, requests, SCRIPT, async (answer, message) => {
      const { headers } = JSON.parse(answer.headers.get('x-responded-json'));
      assert.equal(headers.location, `${site.app.url}/SignIn?ReturnUrl=${returnUrl}`, message);
      await assertRefused(site, answer, message, { script: true });
    });
  }
});

// The recorded status page: CRLF line ends, none after the last line, 276 bytes.
const STATUS_PAGE = [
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

/** The three open addresses for the visitors of `site`, with and without X-Requested-With: fixed content only. */
async function assertThreeAnswers(site) {
  for (const headers of [{}, SCRIPT, { ...SCRIPT, 'sec-fetch-site': 'same-origin' }]) {
    await unadmitted(site, [['GET', '/_services/about']], headers, async (answer, message) => {
      assert.equal(answer.status, 200, message);
      assert.equal(answer.headers.get('content-type'), 'text/html; charset=utf-8', message);
      assert.equal(answer.headers.get('content-length'), '276', message);
      assert.deepEqual(cacheHeaders(answer), NO_CACHE, message);
      assert.deepEqual(answer.headers.getSetCookie(), [], message);
      assert.equal(await answer.text(), STATUS_PAGE, message);
    });
    await unadmitted(site, [['GET', '/_layout/tokenhtml']], headers, async (answer, message) => {
      assert.equal(answer.status, 200, message);
      assert.equal(answer.headers.get('content-type'), 'text/html; charset=utf-8', message);
      assert.deepEqual(cacheHeaders(answer), NO_CACHE, message);
      const input = /^<input name="__RequestVerificationToken" type="hidden" value="([0-9a-f]{64})" \/>$/;
      assert.match(await answer.text(), input, message);
      const names = answer.headers.getSetCookie().map((line) => line.slice(0, line.indexOf('=')));
      assert.ok(names.includes('__RequestVerificationToken'), message);
      const own = names.filter((name) => name !== '__RequestVerificationToken');
      for (const name of own) assert.match(name, /-request-binding-\d$/, message);
    });
    await unadmitted(site, [['GET', '/favicon.ico']], headers, async (answer, message) => {
      assert.equal(answer.status, 404, message);
      assert.equal(answer.headers.get('content-type'), null, message);
      assert.deepEqual(answer.headers.getSetCookie(), [], message);
      const text = await answer.text();
      assert.equal(text.length, 86, message);
      assert.match(text, /^This is a marker file/, message);
    });
  }
}

// @test-kind security+observation: recorded 2026-12-24 on two Power Pages sites, three runs that agree: /_services/about, /_layout/tokenhtml and a missing /favicon.ico are answered without admission, with and without X-Requested-With, and hold only this, for a visitor without any cookie. The request-binding cookie is Mirage's own (lib/portal-request-tokens.mjs)
test('a private site answers three addresses without admission and gives nothing of the site there', async (t) => {
  const all = await visitors(t, {
    // A mock of the address does not speak to a visitor without admission.
    endpoints: [{ path: '/_services/about', method: 'GET', status: 200, body: { invented: 'mock' } }],
  });
  const site = withoutCookie(all);
  await assertThreeAnswers(site);
  await unadmitted(site, [['HEAD', '/_services/about']], {}, async (answer, message) => {
    assert.equal(answer.status, 200, message);
    assert.equal(answer.headers.get('content-length'), '276', message);
    assert.equal(await answer.text(), '', message);
  });
});

const THREE = ['/_services/about', '/_layout/tokenhtml', '/favicon.ico'];
const refusedAsEver = async (site, requests) => {
  for (const headers of [{}, SCRIPT])
    await unadmitted(site, requests, headers, (answer, message, route) =>
      assertRefused(site, answer, message, { script: headers === SCRIPT, api: isApi(route) }),
    );
};

// @test-kind security+observation: recorded 2026-12-24 on two Power Pages sites, runs that agree: an admission whose cookie is cut to half (one run each), a visitor with only the cookies that the site sets (two runs) and a contact with the web role Administrators who is signed in to the portal (three runs) get the three addresses as a visitor without a cookie does, and / stays refused. Mirage answers the status page without the details and tools that a live site shows the administrator. The other addresses and methods are not recorded for them: refused
test('three recorded visitors with cookies get the three addresses and nothing else', async (t) => {
  const site = await recordedVisitors(await visitors(t));
  await assertThreeAnswers(site);
  await refusedAsEver(site, [
    ...SITE_REQUESTS,
    ...API_REQUESTS,
    ...['/members/', '/_services/about/', '/_services/nothing', '/_portal/nothing', '/SignIn', '/robots.txt'].map(
      (route) => ['GET', route],
    ),
    ...THREE.flatMap((route) => ['HEAD', 'POST'].map((method) => [method, route])),
  ]);
  // The token that such a visitor gets opens no write.
  for (const cookie of Object.values(site.cookies)) {
    const visitor = client(site.app);
    const answer = await visitor.request('/_layout/tokenhtml', { headers: { cookie } });
    const token = /value="([0-9a-f]{64})"/.exec(await answer.text())[1];
    const jar = [cookie, ...[...visitor.jar].map(([name, value]) => `${name}=${value}`)].join('; ');
    await unadmitted(
      only(site, { jar }),
      [['POST', '/_api/contacts']],
      { __RequestVerificationToken: token },
      (refused, message) => assertRefused(site, refused, message),
    );
  }
});

// @test-kind security: not recorded, so refused at the three addresses as everywhere else: an expired, unknown or changed admission, a portal session without the web role Administrators or beside an ended admission, and a cookie that the site does not set
test('any other visitor with a cookie and without admission is refused at the three addresses too', async (t) => {
  const site = otherVisitors(await visitors(t));
  await refusedAsEver(site, [...THREE.map((route) => ['GET', route]), ['HEAD', '/_services/about'], ['GET', '/']]);
});

// @test-kind security: only the recorded requests are answered without admission; a neighbouring address, another method, a favicon that exists, a site without the status page and a token from the open address open nothing
test('nothing beside the three recorded addresses opens without admission', async (t) => {
  const site = await visitors(t);
  const closed = [
    ['HEAD', '/_layout/tokenhtml'],
    ['HEAD', '/favicon.ico'],
    ...['/_services/about', '/_layout/tokenhtml', '/favicon.ico'].map((route) => ['POST', route]),
    ...['/_services/about/', '/_Services/About', '/_services/about/x', '/%5fservices/about'].map((r) => ['GET', r]),
    ...['/_layout/tokenhtml/', '/_layout/TokenHtml', '/_layout/', '/Favicon.ico'].map((route) => ['GET', route]),
    ...['/_portal/site/Layout/GetAntiForgeryToken', '/_services/agent/botconfiguration'].map((r) => ['GET', r]),
  ];
  await unadmitted(site, closed, {}, (answer, message) => assertRefused(site, answer, message));
  const fragment = await fetch(site.app.url + '/_layout/tokenhtml');
  const token = /value="([0-9a-f]{64})"/.exec(await fragment.text())[1];
  await unadmitted(site, [['POST', '/_api/contacts']], { __RequestVerificationToken: token }, (answer, message) =>
    assertRefused(site, answer, message),
  );

  const icon = 'adx_webfileid: icon\nadx_name: favicon.ico\nadx_partialurl: favicon.ico\nadx_parentpageid: home';
  const other = await visitors(t, {
    files: {
      'web-files/favicon.webfile.yml': `${icon}\nfilename: favicon.ico\nmimetype: image/x-icon`,
      'web-files/favicon.ico': 'invented icon',
    },
    observed: { servicesAbout: 'not-served' },
  });
  const requests = ['/favicon.ico', '/_services/about'].map((route) => ['GET', route]);
  await unadmitted(other, requests, {}, (answer, message) => assertRefused(other, answer, message));
});

// @test-kind security+contract: an address of Mirage itself on the portal listener is no address of the site: it keeps its own refusal, and a site that nobody can enter opens none of the three addresses
test("Mirage's own addresses and a site that nobody can enter keep the local refusal", async (t) => {
  const site = await visitors(t);
  const refused = async (answer, message) => {
    assert.equal(answer.status, 401, message);
    assert.equal((await answer.json()).error.code, 'PRIVATE_SITE_ACCESS_REQUIRED', message);
    assert.deepEqual(answer.headers.getSetCookie(), [], message);
  };
  for (const headers of [{}, SCRIPT])
    for (const route of ['/_sim/sign-in', '/__sim-static/pcf-host.js'])
      await refused(await fetch(site.app.url + route, { headers, redirect: 'manual' }), route);
  assert.equal((await fetch(`${site.app.adminOrigin}/_sim/api/status`)).status, 200);
  assert.equal((await fetch(`${site.app.url}/.well-known/paqvilo`)).status, 200);

  const { app } = await simulator(t, [], initialState(), {
    observed,
    identityProvider: { privateSiteContactIds: ['alex'] },
  });
  for (const route of ['/_services/about', '/_layout/tokenhtml', '/favicon.ico'])
    await refused(await fetch(app.url + route, { redirect: 'manual' }), route);
});

// @test-kind contract: Mirage's own sign-in ends a followed redirect, so a client that follows redirects does not loop
test('a client that follows the redirect of a private site stops at the sign-in', async (t) => {
  const { app, idp } = await simulator(t, ENTRA, initialState(), {
    observed,
    identityProvider: { privateSiteContactIds: ['alex'] },
  });
  for (const [method, route] of [
    ['GET', '/'],
    ['POST', '/_api/contacts'],
    ['GET', '/SignIn?returnUrl=%2F'],
  ]) {
    const answer = await fetch(app.url + route, { method });
    assert.equal(answer.status, 200, route);
    assert.equal(new URL(answer.url).origin, idp.origin, route);
    assert.ok((await answer.text()).includes('data-contact-id="alex"'), route);
  }
});

// @test-kind security: a refusal starts no session, also for a refused address and for a request from another origin
test('a refused address and a refused origin set no cookie', async (t) => {
  const { app } = await simulator(t, ENTRA, initialState(), {
    observed,
    identityProvider: { privateSiteContactIds: ['alex'] },
  });
  const fetchSite = { 'sec-fetch-site': 'cross-site' };
  for (const [route, status, init] of [
    ['/a%26b/', 500, navigation],
    ['/', 403, { headers: { origin: 'https://contoso.example' } }],
    ['/', 403, { method: 'POST', headers: fetchSite }],
  ]) {
    const answer = await fetch(app.url + route, { redirect: 'manual', ...init });
    assert.equal(answer.status, status, route);
    assert.deepEqual(answer.headers.getSetCookie(), [], route);
  }
});
