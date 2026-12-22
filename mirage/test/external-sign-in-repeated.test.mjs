// @test-kind contract: one external user becomes one contact however often and beside whatever other work the callback is requested; the local store serializes the writes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  LOCAL_PROVIDER,
  choose,
  client,
  formBody,
  initialState,
  postBack,
  simulator,
  startSignIn,
} from './support/external-sign-in.mjs';

const MAPPING = ['Authentication/OpenIdConnect/Local/AllowContactMappingWithEmail', 'true'];
const INVITATIONS = ['Authentication/Registration/InvitationEnabled', 'true'];
const dana = { given_name: 'Dana', family_name: 'New', email: 'dana@example.test' };

/** A browser that the provider has answered: `callback` is the ExternalLoginCallback request it has yet to send. */
async function answered({ app, idp }, newUser) {
  const browser = client(app);
  const challenge = await startSignIn(browser, {});
  const html = await choose(browser, challenge.headers.get('location'), { newUser });
  const response = await postBack(browser, html, idp.origin);
  assert.equal(response.headers.get('x-sim-route'), 'external-login-response');
  return { browser, callback: response.headers.get('location') };
}
/**
 * Runs `requests` while another transaction holds the store: both have read the data before either may write. `queued`
 * store transactions are waited for, so the order does not depend on the speed of the host.
 */
async function behindTransaction(app, queued, requests) {
  const { promise, resolve: release } = Promise.withResolvers();
  const before = app.store.transactionsQueued ?? 0;
  const held = app.store.transact(() => promise);
  const answers = Promise.all(requests());
  let settled = false;
  answers.finally(() => (settled = true)).catch(() => {});
  while (!settled && app.store.transactionsQueued < before + 1 + queued) await delay(5);
  release();
  await held;
  return answers;
}
const rows = (app, table) => app.store.snapshot({ tables: [table] }).tables[table] ?? [];
const contactsOf = (app, email) => rows(app, 'contact').filter((row) => row.emailaddress1 === email);
const linksOf = (app) => rows(app, 'adx_externalidentity').map((row) => row.adx_contactid.id ?? row.adx_contactid);
const routes = (answers) => answers.map((answer) => answer.headers.get('x-sim-route')).sort();
const registrations = async (browser) =>
  (await (await browser.request('/_sim/api/audit?kind=registration')).json()).items.length;
const invitation = (fields) =>
  initialState({
    tables: {
      adx_invitation: [
        { adx_invitationid: 'invitation', adx_name: 'Invitation', statecode: 0, statuscode: 1, ...fields },
      ],
    },
    mappings: {
      adx_invitation: { entitySet: 'adx_invitations', idColumn: 'adx_invitationid', nameColumn: 'adx_name' },
    },
  });

for (const uniqueEmail of ['true', 'false'])
  test(`a repeated callback registers one contact (RequireUniqueEmail ${uniqueEmail})`, async (t) => {
    const site = await simulator(t, [
      ...LOCAL_PROVIDER,
      ['Authentication/UserManager/UserValidator/RequireUniqueEmail', uniqueEmail],
    ]);
    const { browser, callback } = await answered(site, dana);
    const answers = await behindTransaction(site.app, 2, () => [browser.request(callback), browser.request(callback)]);
    assert.deepEqual(
      answers.map((answer) => answer.status),
      [302, 302],
    );
    assert.deepEqual(routes(answers), ['external-sign-in', 'external-sign-in-registration']);
    const [contact, ...others] = contactsOf(site.app, dana.email);
    assert.deepEqual(others, []);
    assert.deepEqual(linksOf(site.app), [contact.contactid]);
    // The contact and its identity, once.
    assert.equal(await registrations(browser), 2);
    assert.equal((await (await browser.request('/_sim/api/session')).json()).contactId, contact.contactid);
  });

test('two external users with one email address: the second registration is refused', async (t) => {
  const site = await simulator(t);
  const first = await answered(site, dana);
  const second = await answered(site, { ...dana, given_name: 'Other' });
  const answers = await behindTransaction(site.app, 2, () => [
    first.browser.request(first.callback),
    second.browser.request(second.callback),
  ]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [302, 409]);
  const refused = answers.find((answer) => answer.status === 409);
  assert.match(await refused.text(), /Email already in use: dana@example\.test belongs to another contact/);
  assert.equal(contactsOf(site.app, dana.email).length, 1);
  assert.equal(linksOf(site.app).length, 1);
  // An address that is already in use is refused at once, without a turn behind the running transaction.
  const third = await answered(site, { ...dana, given_name: 'Third' });
  const { promise, resolve: release } = Promise.withResolvers();
  const held = site.app.store.transact(() => promise);
  try {
    const late = await third.browser.request(third.callback, { signal: AbortSignal.timeout(20_000) });
    assert.equal(late.status, 409);
  } finally {
    release();
    await held;
  }
});

test('contact mapping with email: a repeated callback links one identity, and a contact registered meanwhile is mapped', async (t) => {
  const site = await simulator(t, [...LOCAL_PROVIDER, MAPPING]);
  const alex = await answered(site, { given_name: 'Alex', family_name: 'Elsewhere', email: 'alex@example.test' });
  const repeated = await behindTransaction(site.app, 2, () => [
    alex.browser.request(alex.callback),
    alex.browser.request(alex.callback),
  ]);
  assert.deepEqual(routes(repeated), ['external-sign-in', 'external-sign-in-email-mapping']);
  assert.deepEqual(linksOf(site.app), ['alex']);

  const first = await answered(site, dana);
  const second = await answered(site, { ...dana, given_name: 'Other' });
  const both = await behindTransaction(site.app, 2, () => [
    first.browser.request(first.callback),
    second.browser.request(second.callback),
  ]);
  assert.deepEqual(routes(both), ['external-sign-in-email-mapping', 'external-sign-in-registration']);
  const [contact, ...others] = contactsOf(site.app, dana.email);
  assert.deepEqual(others, []);
  assert.deepEqual(linksOf(site.app), ['alex', contact.contactid, contact.contactid]);
});

test('a contact deactivated while the sign-in waits is not mapped by email', async (t) => {
  const site = await simulator(
    t,
    [...LOCAL_PROVIDER, MAPPING, ['Authentication/Registration/Enabled', 'false']],
    initialState(),
    { identityProvider: { newUser: 'always' } },
  );
  const alex = await answered(site, { given_name: 'Alex', family_name: 'Elsewhere', email: 'alex@example.test' });
  const { promise, resolve: release } = Promise.withResolvers();
  const before = site.app.store.transactionsQueued ?? 0;
  const held = site.app.store.transact(async () => {
    await promise;
    site.app.store.state.tables.contact.find((row) => row.contactid === 'alex').statecode = 1;
  });
  const answer = alex.browser.request(alex.callback);
  while (site.app.store.transactionsQueued < before + 2) await delay(5);
  release();
  await held;
  assert.equal((await answer).status, 403);
  assert.deepEqual(linksOf(site.app), []);
});

test('a repeated group invitation callback registers one contact and counts one redemption', async (t) => {
  const site = await simulator(
    t,
    [...LOCAL_PROVIDER, INVITATIONS],
    invitation({ adx_invitationcode: 'GROUP', adx_type: 756150001, adx_maximumredemptions: 5 }),
  );
  const { browser, callback } = await answered(site, dana);
  const target = `${callback}&InvitationCode=GROUP`;
  const answers = await behindTransaction(site.app, 2, () => [browser.request(target), browser.request(target)]);
  assert.deepEqual(routes(answers), ['external-sign-in', 'external-sign-in-invitation']);
  assert.equal(contactsOf(site.app, dana.email).length, 1);
  assert.equal(linksOf(site.app).length, 1);
  assert.equal(rows(site.app, 'adx_invitation')[0].adx_redemptions, 1);
});

test('a repeated single invitation callback or form post signs in the invited contact', async (t) => {
  const single = { adx_invitationcode: 'SINGLE', adx_type: 756150000, adx_invitecontact: 'casey' };
  const required = ['Authentication/Registration/OpenRegistrationEnabled', 'false'];
  {
    const site = await simulator(t, [...LOCAL_PROVIDER, INVITATIONS, required], invitation(single));
    const { browser, callback } = await answered(site, dana);
    const target = `${callback}&InvitationCode=SINGLE`;
    const answers = await behindTransaction(site.app, 2, () => [browser.request(target), browser.request(target)]);
    assert.deepEqual(routes(answers), ['external-sign-in', 'external-sign-in-invitation']);
    assert.deepEqual(linksOf(site.app), ['casey']);
    assert.equal(rows(site.app, 'adx_invitation')[0].adx_redemptions, 1);
  }
  // The code typed on the redemption page, posted again with the same pending external sign-in.
  {
    const site = await simulator(t, [...LOCAL_PROVIDER, INVITATIONS, required], invitation(single));
    const { browser, callback } = await answered(site, dana);
    assert.equal((await browser.request(callback)).headers.get('x-sim-route'), 'invitation-required');
    const pending = [...browser.jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const form = formBody({ __RequestVerificationToken: await browser.token(), InvitationCode: 'SINGLE' });
    const post = () =>
      browser.request('/Account/Login/RedeemInvitation', { ...form, headers: { ...form.headers, cookie: pending } });
    assert.equal((await post()).headers.get('x-sim-route'), 'external-sign-in-invitation');
    assert.equal((await post()).headers.get('x-sim-route'), 'external-sign-in');
    assert.deepEqual(linksOf(site.app), ['casey']);
    // Another visitor still gets the platform's one message for a used code.
    const other = await answered(site, { ...dana, email: 'other@example.test' });
    await other.browser.request(other.callback);
    const refused = await other.browser.request(
      '/Account/Login/RedeemInvitation',
      formBody({ __RequestVerificationToken: await other.browser.token(), InvitationCode: 'SINGLE' }),
    );
    assert.equal(refused.status, 200);
    assert.match(await refused.text(), /Invalid invitation code\./);
  }
});

test('a local registration refuses the address of an external user registered while it waits', async (t) => {
  const local = new Map([
    ...LOCAL_PROVIDER,
    ['Authentication/Registration/LocalLoginEnabled', 'true'],
    ['Authentication/Registration/CaptchaEnabled', 'false'],
  ]);
  const site = await simulator(t, [...local], initialState(), { identityProvider: { localAccounts: true } });
  const { browser, callback } = await answered(site, dana);
  const visitor = client(site.app);
  const prefix = 'ctl00$ctl00$ContentContainer$MainContent$MainContent$';
  const form = formBody({
    __RequestVerificationToken: await visitor.token(),
    [prefix + 'EmailTextBox']: dana.email,
    [prefix + 'UserNameTextBox']: 'dana-local',
    [prefix + 'PasswordTextBox']: 'Fixture-first-21',
    [prefix + 'ConfirmPasswordTextBox']: 'Fixture-first-21',
  });
  let external;
  const [registered] = await behindTransaction(site.app, 2, () => {
    external = browser.request(callback);
    return [
      (async () => {
        // The external registration is queued first.
        while (site.app.store.transactionsQueued < 2) await delay(5);
        return visitor.request('/Account/Login/Register', form);
      })(),
      external,
    ];
  });
  assert.equal((await external).headers.get('x-sim-route'), 'external-sign-in-registration');
  assert.equal(registered.status, 409);
  assert.match(await registered.text(), /These details cannot be used for local registration\./);
  assert.equal(contactsOf(site.app, dana.email).length, 1);
});
