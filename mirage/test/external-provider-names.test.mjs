// @test-kind contract: every configured external provider keeps an address of its own in the local identity provider and in the sign-in state, whatever its name; the slug format is Mirage's own
import test from 'node:test';
import assert from 'node:assert/strict';
import { externalProviders } from '../lib/external-login.mjs';
import { client, choose, formBody, postBack, simulator, startSignIn } from './support/external-sign-in.mjs';

const ENABLED = [
  ['Authentication/Registration/ExternalLoginEnabled', 'true'],
  ['Authentication/Registration/LocalLoginEnabled', 'false'],
];
const slugs = (entries) =>
  Object.fromEntries(
    externalProviders({ settings: Object.fromEntries(entries) }).map((provider) => [provider.key, provider.slug]),
  );
const saml = (name, id = `urn:invented:${name}`) => [`Authentication/SAML2/${name}/AuthenticationType`, id];
const oauth = (name) => [
  [`Authentication/OpenAuth/${name}/ClientId`, `client of ${name}`],
  [`Authentication/OpenAuth/${name}/ClientSecret`, `invented secret of ${name}`],
];

test('names that give the same slug get different ones; every other slug stays as it was', () => {
  const alone = slugs([saml('Contoso Staff'), saml('Partner')]);
  assert.deepEqual(alone, { 'Contoso Staff': 'saml2-contoso-staff', Partner: 'saml2-partner' });
  const both = slugs([saml('Contoso Staff'), saml('Contoso-Staff'), saml('Partner')]);
  assert.equal(both['Contoso Staff'], alone['Contoso Staff']);
  assert.equal(both.Partner, alone.Partner);
  assert.match(both['Contoso-Staff'], /^saml2-contoso-staff-[0-9a-f]{8}$/);
  // The suffix comes from the name, so a further clash does not move it.
  const more = slugs([saml('Contoso Staff'), saml('Contoso_Staff'), saml('Contoso-Staff')]);
  assert.equal(more['Contoso-Staff'], both['Contoso-Staff']);
  assert.equal(new Set(Object.values(more)).size, 3);
  // A provider whose own name gives the suffixed slug keeps it.
  const taken = both['Contoso-Staff'].slice('saml2-'.length);
  const reserved = slugs([saml('Contoso Staff'), saml('Contoso-Staff'), saml(taken)]);
  assert.equal(reserved[taken], both['Contoso-Staff']);
  assert.equal(new Set(Object.values(reserved)).size, 3);
});

test('long and non-Latin names of one type stay apart and within the length an address allows', () => {
  const long = 'Contoso '.repeat(8);
  for (const prefix of ['SAML2', 'WsFederation']) {
    const found = slugs(
      ['A', 'B', 'C'].map((end) => [
        `Authentication/${prefix}/${long}${end}/AuthenticationType`,
        `urn:invented:${end}`,
      ]),
    );
    assert.equal(new Set(Object.values(found)).size, 3);
    for (const slug of Object.values(found)) assert.match(slug, /^[a-z0-9][a-z0-9-]{0,63}$/);
  }
  assert.equal(new Set(Object.values(slugs([saml('Клиенты'), saml('Партнёры')]))).size, 2);
});

test('a default client ID follows the slug and a configured one is kept', () => {
  const [first, second, third] = externalProviders({
    settings: Object.fromEntries([
      saml('Contoso Staff'),
      saml('Contoso-Staff'),
      saml('Contoso_Staff'),
      ['Authentication/SAML2/Contoso_Staff/ServiceProviderRealm', 'urn:invented:portal'],
    ]),
  });
  assert.equal(first.clientId, 'paqvilo-mirage-contoso-staff');
  assert.equal(second.clientId, `paqvilo-mirage-${second.slug.slice('saml2-'.length)}`);
  assert.equal(third.clientId, 'urn:invented:portal');
});

test('the chosen provider of two with the same slug signs the visitor in and is stored with the identity', async (t) => {
  const settings = [
    ...ENABLED,
    saml('Contoso Staff', 'urn:invented:saml-staff'),
    saml('Contoso-Staff', 'urn:invented:saml-partners'),
    ['Authentication/WsFederation/Contoso Staff/AuthenticationType', 'urn:invented:sts-staff'],
    ['Authentication/WsFederation/Contoso-Staff/AuthenticationType', 'urn:invented:sts-partners'],
    ['Authentication/OpenIdConnect/Клиенты/Authority', 'https://clients.example.test/'],
    ['Authentication/OpenIdConnect/Партнёры/Authority', 'https://partners.example.test/'],
    ...oauth('Contoso Staff'),
    ...oauth('Contoso-Staff'),
  ];
  const { app, idp } = await simulator(t, settings);
  for (const provider of [
    'urn:invented:saml-staff',
    'urn:invented:saml-partners',
    'urn:invented:sts-staff',
    'urn:invented:sts-partners',
    'https://clients.example.test/',
    'https://partners.example.test/',
  ]) {
    const browser = client(app);
    const challenge = await startSignIn(browser, { provider });
    const answer = await choose(browser, challenge.headers.get('location'), { contactId: 'alex' });
    const reply = await postBack(browser, answer, idp.origin);
    assert.equal(reply.status, 302, provider);
    await browser.request(reply.headers.get('location'));
    assert.equal((await (await browser.request('/_sim/api/session')).json()).contactId, 'alex', provider);
    const stored = app.store.tableRows('adx_externalidentity').at(-1);
    assert.equal(stored.adx_identityprovidername, provider);
  }
  // OAuth 2.0 answers on /signin-<name>, which both names share: the state names the provider.
  for (const provider of ['Contoso Staff', 'Contoso-Staff']) {
    const browser = client(app);
    const challenge = await startSignIn(browser, { provider });
    const authorize = new URL(challenge.headers.get('location'));
    assert.equal(authorize.searchParams.get('client_id'), `client of ${provider}`);
    const html = await (await browser.request(authorize.href, { headers: { 'sec-fetch-site': 'cross-site' } })).text();
    const subject = /data-subject="([^"]+)" data-contact-id="alex"/.exec(html)[1];
    const answer = await browser.request(
      authorize.origin + authorize.pathname,
      formBody({ ...Object.fromEntries(authorize.searchParams), subject }),
    );
    const reply = new URL(answer.headers.get('location'));
    assert.equal(reply.pathname, '/signin-contoso-staff');
    const callback = await browser.request(reply.href, { headers: { 'sec-fetch-site': 'cross-site' } });
    await browser.request(callback.headers.get('location'));
    assert.equal((await (await browser.request('/_sim/api/session')).json()).contactId, 'alex', provider);
    assert.equal(app.store.tableRows('adx_externalidentity').at(-1).adx_identityprovidername, provider);
  }
});
