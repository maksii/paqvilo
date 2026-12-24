// @test-kind security+contract: the local private-site admission gate protects portal surfaces independently of portal web roles and contact sign-in.
import assert from 'node:assert/strict';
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
  // Not recorded: the platform's own addresses keep the local refusal.
  for (const route of ['/_layout/tokenhtml', '/resource/powerappsportal/img/Lock.png']) {
    const result = await browser.request(route);
    assert.equal(result.status, 401, route);
    assert.equal((await result.json()).error.code, 'PRIVATE_SITE_ACCESS_REQUIRED');
  }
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
async function visitors(t) {
  const clock = fixedClock(Date.parse('2026-04-01T08:00:00.000Z'));
  const state = initialState();
  state.settings = { permissionMode: 'permissive' };
  const { app, idp } = await simulator(t, [...ENTRA, ...WEB_API], state, {
    clock,
    files: THEME,
    observed,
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
  return { app, idp, write, contacts, cookies };
}

/** Each request of each visitor without admission, with `headers` added; nothing is written. */
async function unadmitted(site, requests, headers, check) {
  const rows = site.contacts();
  for (const [visitor, cookie] of Object.entries(site.cookies))
    for (const [method, route] of requests) {
      const init = method === 'POST' ? site.write(headers) : { method, headers: { ...headers } };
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

// @test-kind security: what was not recorded (HEAD, other methods, /_services/, the platform's own addresses, another X-Requested-With) keeps the local refusal and gives nothing
test('a private site refuses the requests that were not recorded', async (t) => {
  const site = await visitors(t);
  const refused = async (answer, message) => {
    assert.equal(answer.status, 401, message);
    const body = await answer.text();
    if (body) assert.equal(JSON.parse(body).error.code, 'PRIVATE_SITE_ACCESS_REQUIRED', message);
    assert.deepEqual(answer.headers.getSetCookie(), [], message);
  };
  const addresses = [
    ['HEAD', '/'],
    ['HEAD', '/theme.css'],
    ['PATCH', '/_api/contacts(alex)'],
    ['DELETE', '/_api/contacts(alex)'],
    ['GET', '/_services/about'],
    ['GET', '/_layout/tokenhtml'],
  ];
  await unadmitted(site, addresses, {}, refused);
  for (const value of ['fetch', 'xmlhttprequest'])
    await unadmitted(site, [...SITE_REQUESTS, ...API_REQUESTS], { 'x-requested-with': value }, refused);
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
