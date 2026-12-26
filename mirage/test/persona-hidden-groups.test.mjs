// @test-kind contract: a startup profile's personaGroups shorten picker lists only; keys, scenarios and the default persona resolve in the full catalogue (mirage/docs/data-packs.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPersonaSession } from '../testing/personas.mjs';
import { startIdentityProvider } from '../lib/identity-provider.mjs';
import { personaViews } from '../lib/startup-profiles.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { identityChooserFixture } from './fixtures/identity-chooser.mjs';
import { contactId, personaFixture } from './fixtures/persona-catalog.mjs';

// The fixture spreads its personas over five groups: person-1 is in group-0, person-3 in group-2. Five contacts of the
// 60 are in no catalogue.
const hidden = { key: 'person-3', group: 'group-2', contactId: contactId(3) };
const profile = (extra) => ({ name: 'team', datasets: [], personaGroups: ['group-0'], ...extra });
const api = async (app, query = '') => (await fetch(`${app.url}/__sim/api/personas${query}`)).json();
const keys = (report) => report.personas.map((persona) => persona.key);

test('a hidden persona signs in by key, launch and test session, and the list stays filtered', async (t) => {
  const { app, call } = await personaFixture(t, { startupProfile: profile() });
  const listed = await api(app);
  assert.deepEqual(
    listed.groups.map((group) => group.id),
    ['group-0'],
  );
  assert.equal(keys(listed).includes(hidden.key), false);
  assert.deepEqual(listed.groupFilter, { showingAll: false, hidden: 60 - listed.total });

  const review = await fetch(`${app.url}/_sim/sign-in?persona=${hidden.key}`);
  assert.equal(review.status, 200);
  assert.match(await review.text(), new RegExp(`data-persona-row="${hidden.key}"`));
  const launched = await call('/personas/launch', 'POST', { personaKey: hidden.key });
  assert.equal(launched.response.status, 200);
  assert.equal(launched.value.contactId, hidden.contactId);
  const session = await createPersonaSession({ origin: app.url, personaKey: hidden.key });
  assert.equal(session.persona.contactId, hidden.contactId);

  const unknown = await fetch(`${app.url}/_sim/sign-in?persona=persn-3`);
  assert.equal(unknown.status, 404);
  assert.match(await unknown.text(), /Unknown persona .*persn-3.*Closest keys: .*person-3/);
});

test('a hidden scenario launches and a hidden default persona is accepted', async (t) => {
  const visitor = { key: 'visitor', contactId: contactId(58), group: 'group-2' };
  const pack = {
    id: 'walkthrough',
    name: 'Walkthrough',
    description: 'Invented scenario',
    matches: () => true,
    presets: () => ({}),
    personaCatalog: {
      version: 1,
      groups: [{ id: visitor.group, label: 'Group 2' }],
      personas: [{ ...visitor, extensions: { 'walkthrough:note': 'kept' } }],
      scenarios: [{ id: 'visit', label: 'Visit', persona: visitor.key, group: visitor.group }],
    },
  };
  const { app, call } = await personaFixture(t, {
    packs: [pack],
    startupProfile: profile({ defaultPersona: visitor.key }),
  });
  assert.deepEqual(
    (await api(app)).scenarios.map((scenario) => scenario.id),
    ['review-flow'],
  );
  const launched = await call('/personas/launch', 'POST', { scenario: 'visit' });
  assert.equal(launched.response.status, 200, JSON.stringify(launched.value));
  assert.equal(launched.value.contactId, visitor.contactId);
  const session = await (await fetch(`${app.url}/_sim/api/session`)).json();
  assert.equal(session.defaultPersona.contactId, visitor.contactId);
  const opened = await createPersonaSession({ origin: app.url, scenario: 'visit' });
  assert.deepEqual(opened.persona.extensions, { 'walkthrough:note': 'kept' });
});

test('the pickers offer a switch that shows all groups and hides them again', async (t) => {
  const { app } = await personaFixture(t, { startupProfile: profile() });
  const all = await api(app, '?personaGroups=all');
  assert.equal(all.total, 60);
  assert.equal(all.groupFilter.showingAll, true);
  const page = async (query) => (await fetch(`${app.url}/SignIn${query}`)).text();
  const switchOf = (html) => /<a [^>]*href="([^"]*)" data-persona-groups-switch>([^<]*)</.exec(html)?.slice(1);
  const focused = await page('?returnUrl=%2F');
  assert.equal(focused.includes('data-persona-row="person-3"'), false);
  assert.deepEqual(switchOf(focused), [
    '/SignIn?returnUrl=%2F&amp;personaGroups=all',
    `Show all groups (${all.groupFilter.hidden} more)`,
  ]);
  const full = await page('?returnUrl=%2F&personaGroups=all');
  assert.equal(full.includes('data-persona-row="person-3"'), true);
  assert.deepEqual(switchOf(full), ['/SignIn?returnUrl=%2F', 'Show only the profile’s groups']);
});

test('a site without personaGroups shows no switch and reports no filter', async (t) => {
  const { app } = await personaFixture(t);
  assert.equal((await api(app)).groupFilter, undefined);
  assert.equal((await (await fetch(`${app.url}/SignIn`)).text()).includes('data-persona-groups-switch'), false);
});

test('the identity provider chooser has the same switch and keeps it while searching', async (t) => {
  const { users, report, provider, params } = identityChooserFixture(40);
  const total = report.personas.length + (report.other ?? []).length;
  const views = personaViews({ scenarios: [], ...report, total }, { personaGroups: [report.groups[0].id] });
  const idp = await startIdentityProvider({
    providers: () => [provider],
    users: () => users,
    personaCatalog: (query) => (query.get('personaGroups') === 'all' ? views.full : views.focused),
    registration: () => ({ registration: false }),
  });
  ownedFixture(t).add(() => idp.close());
  const url = new URL(idp.authority(provider) + 'oauth2/authorize');
  url.search = new URLSearchParams({ ...params, q: 'persona' });
  const focused = await (await fetch(url)).text();
  assert.match(focused, new RegExp(`${views.focused.total} available · <a [^>]*>Show all groups`));
  const link = /href="([^"]*)" data-persona-groups-switch/.exec(focused)[1].replaceAll('&amp;', '&');
  assert.equal(new URL(link, url).searchParams.get('q'), 'persona');
  const full = await (await fetch(new URL(link, url))).text();
  assert.match(full, new RegExp(`${total} available · <a [^>]*>Show only the profile’s groups`));
  assert.match(full, /<input type="hidden" name="personaGroups" value="all">/);
  assert.doesNotMatch(full, /<dt>personaGroups</, 'the switch is no part of the authorization request');
});
