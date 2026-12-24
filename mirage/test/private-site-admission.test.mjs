// @test-kind security+contract: the local private-site admission gate protects portal surfaces independently of portal web roles and contact sign-in.
import assert from 'node:assert/strict';
import test from 'node:test';
import { choose, client, initialState, postBack, simulator, startSignIn } from './support/external-sign-in.mjs';

const ENTRA_AUTHORITY = 'https://login.windows.net/0f0f0f0f-1111-4222-8333-444444444444/';
const ENTRA = [
  ['Authentication/Registration/AzureADLoginEnabled', 'true'],
  ['Authentication/OpenIdConnect/AzureAD/Authority', ENTRA_AUTHORITY],
];
const observed = { siteVisibility: 'private', evidence: 'Synthetic private-site fixture' };
const navigation = { headers: { accept: 'text/html' } };

test('private-site admission uses a separate local Entra session and only its approved active identities', async (t) => {
  const { app, idp } = await simulator(t, ENTRA, initialState(), {
    observed,
    identityProvider: { privateSiteContactIds: ['alex'] },
  });
  const browser = client(app);
  for (const route of ['/', '/_api/contacts', '/_layout/tokenhtml', '/resource/powerappsportal/img/Lock.png']) {
    const result = await browser.request(route);
    assert.equal(result.status, 401, route);
    assert.equal((await result.json()).error.code, 'PRIVATE_SITE_ACCESS_REQUIRED');
  }
  const contactSession = app.signIn('alex');
  assert.equal((await browser.request('/', { headers: { cookie: contactSession.cookieHeader } })).status, 401);

  const blocked = client(app);
  const blockedChallenge = await blocked.request('/', navigation);
  assert.equal(blockedChallenge.status, 302);
  const blockedReply = await choose(blocked, blockedChallenge.headers.get('location'), { contactId: 'blair' });
  const refusal = await postBack(blocked, blockedReply, idp.origin);
  assert.equal(refusal.status, 403);
  assert.equal((await refusal.json()).error.code, 'PRIVATE_SITE_ACCESS_DENIED');
  assert.equal((await blocked.request('/')).status, 401);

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
  assert.equal((await browser.request('/')).status, 401, 'an inactive fixture contact loses admission');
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
