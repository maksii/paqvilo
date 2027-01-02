// @test-kind contract: the simulator's local override administration (settings, snippets, web roles, reset); no native capture is cited
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import {
  applyPortalOverrides,
  mergePortalValues,
  portalOverrideEntries,
  validatePortalOverrides,
} from '../lib/portal-overrides.mjs';
import { connectRuntime } from '../testing/runtime.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, ownedClose, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

// persist: a state file, for the test that restarts from it; the others run in memory (a state file costs a full
// serialization and fsync per transaction).
async function setupPortalOverrides(t, { persist = false } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-portal-overrides-'));
  let app;
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Test',
    'web-pages/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: main',
    'page-templates/Main.pagetemplate.yml':
      'adx_pagetemplateid: main\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: false',
    'web-templates/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'web-templates/Main.webtemplate.source.html':
      '<html><body><h1>{{ snippets.Greeting }}</h1><p>{{ settings.Theme }}</p></body></html>',
    'content-snippets/Greeting.contentsnippet.yml': 'adx_contentsnippetid: greeting\nadx_name: Greeting',
    'content-snippets/Greeting.contentsnippet.value.html': 'Source greeting',
    'sitesetting.yml':
      '- adx_name: Theme\n  adx_value: Source theme\n- adx_name: Webapi/item/enabled\n  adx_value: true\n- adx_name: Webapi/item/fields\n  adx_value: itemid,name',
    'web-roles/Reader.webrole.yml': 'adx_webroleid: reader\nadx_name: Reader\nadx_authenticatedusersrole: false',
  };
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(directory, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  const stateFile = persist ? path.join(directory, 'state.json') : undefined;
  const initial = {
    mappings: { item: { entitySet: 'items', idColumn: 'itemid' } },
    tables: { item: [{ itemid: 'one', name: 'Allowed' }] },
    permissions: [{ id: 'grant', entity: 'item', roles: ['Reader'], operations: ['read'], scope: 'global' }],
    simulator: { identity: { id: 'person', roles: ['Reader'] } },
  };
  app = ownedClose(t, await createSimulator({ sourceDir: directory, stateFile, watch: false, initial }));
  return {
    get app() {
      return app;
    },
    directory,
    stateFile,
    files,
    restart: async () => {
      await app.close();
      app = ownedClose(t, await createSimulator({ sourceDir: directory, stateFile, watch: false }));
      return app;
    },
  };
}

test('portal overrides validate names/types and leave source immutable', () => {
  const source = { settings: { a: 'source' }, snippets: { hello: 'source' } };
  const result = applyPortalOverrides(source, { settings: { a: null }, snippets: { hello: 'edited' } });
  assert.equal(result.settings.a, undefined);
  assert.equal(result.snippets.hello, 'edited');
  assert.equal(source.snippets.hello, 'source');
  for (const [value, message] of [
    [[], /must be an object/],
    [{ wrong: {} }, /support settings, snippets/],
    [{ settings: { a: 42 } }, /string or null/],
    [{ snippets: JSON.parse('{"__proto__":"bad"}') }, /valid name/],
  ])
    assert.throws(() => validatePortalOverrides(value), message);
});

test('local web role changes control contact memberships and actual API read grants', async (t) => {
  const fixture = await setupPortalOverrides(t);
  const local = fixture.app.store.snapshot();
  local.mappings.contact = { entitySet: 'contacts', idColumn: 'contactid' };
  local.tables.contact = [{ contactid: 'person', fullname: 'Member' }];
  local.simulator.identity = { id: 'person', contactId: 'person', roles: [], roleSource: 'memberships' };
  local.simulator.contactRoles = [];
  await fixture.app.store.replaceState(local);
  await fixture.app.reload();
  // Portal API reads run as a browser session for the contact (its memberships decide).
  const reader = () => ({ headers: signInHeaders(fixture.app, 'person') });
  const request = async (value, method = 'PATCH') => {
    const state = await (await fetch(fixture.app.url + '/_sim/api/state?summary=1')).json();
    return fetch(fixture.app.url + '/_sim/api/portal-roles/reader', {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': state.csrf },
      ...(method === 'DELETE' ? {} : { body: JSON.stringify({ value }) }),
    });
  };
  assert.equal((await fetch(fixture.app.url + '/_api/items', reader())).status, 403);
  assert.equal((await request({ name: 'Reader', authenticatedUsersRole: true })).status, 200);
  assert.equal((await fetch(fixture.app.url + '/_api/items', reader())).status, 200);
  assert.equal((await fetch(fixture.app.url + '/_api/items?$select=name&$select=itemid', reader())).status, 400);
  assert.equal((await request(null)).status, 200);
  assert.equal((await fetch(fixture.app.url + '/_api/items', reader())).status, 403);
  assert.equal((await request(undefined, 'DELETE')).status, 200);
  assert.equal((await fetch(fixture.app.url + '/_api/items', reader())).status, 403);
  assert.equal(fixture.app.portal.records.find((row) => row.id === 'reader').adx_authenticatedusersrole, false);
});

// Hang guard only: it drives a runtime, the CLI or child processes through this file's fixtures; on a loaded slow host that is slow, not hung.
test(
  'admin settings/snippets affect Liquid and API, persist/reload, reset to current source and require CSRF',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const fixture = await setupPortalOverrides(t, { persist: true });
    const snippets = await (await fetch(fixture.app.url + '/_sim/api/portal-snippets')).json();
    assert.equal(snippets[0].value, 'Source greeting');
    // Portal API reads run as a browser session with the Reader role (a session role override).
    const reader = () => ({ headers: signInHeaders(fixture.app, 'person', { roles: ['Reader'] }) });
    const mutate = async (kind, id, value, method = 'PATCH') =>
      fetch(fixture.app.url + '/_sim/api/' + kind + '/' + encodeURIComponent(id), {
        method,
        headers: {
          'content-type': 'application/json',
          'x-sim-csrf': (await (await fetch(fixture.app.url + '/__sim/api/state?summary=1')).json()).csrf,
        },
        ...(method === 'DELETE' ? {} : { body: JSON.stringify({ value }) }),
      });
    assert.equal((await mutate('portal-settings', 'Theme', 42)).status, 400);
    assert.match(await (await fetch(fixture.app.url + '/')).text(), /Source greeting/);
    assert.equal(
      (
        await fetch(fixture.app.url + '/_sim/api/portal-snippets/Greeting', {
          method: 'PATCH',
          body: '{"value":"bad"}',
        })
      ).status,
      403,
    );
    assert.equal((await mutate('portal-snippets', 'Greeting', '{{ settings.Theme }} local')).status, 200);
    assert.equal((await mutate('portal-settings', 'Theme', 'Custom theme')).status, 200);
    assert.match(await (await fetch(fixture.app.url + '/')).text(), /Custom theme local/);
    assert.equal((await fetch(fixture.app.url + '/_api/items', reader())).status, 200);
    assert.equal((await mutate('portal-settings', 'Webapi/item/enabled', 'false')).status, 200);
    assert.equal((await fetch(fixture.app.url + '/_api/items', reader())).status, 404);
    await fixture.restart();
    assert.match(await (await fetch(fixture.app.url + '/')).text(), /Custom theme local/);
    await fs.writeFile(
      path.join(fixture.directory, 'content-snippets/Greeting.contentsnippet.value.html'),
      'Fresh source',
    );
    await fixture.app.reload();
    assert.match(await (await fetch(fixture.app.url + '/')).text(), /Custom theme local/);
    assert.equal((await mutate('portal-snippets', 'Greeting', undefined, 'DELETE')).status, 200);
    assert.match(await (await fetch(fixture.app.url + '/')).text(), /Fresh source/);
    assert.equal((await mutate('portal-settings', 'Theme', null)).status, 200);
    assert.equal(fixture.app.portal.settings.Theme, undefined);
    assert.equal(
      await fs.readFile(path.join(fixture.directory, 'sitesetting.yml'), 'utf8'),
      fixture.files['sitesetting.yml'],
    );
  },
);

test('an override in another letter case changes the exported value under its exported spelling', () => {
  const source = {
    settings: { 'Webapi/item/enabled': 'true', Theme: 'Source' },
    settingEnvironmentVariables: { 'Service/Key': 'x_key' },
    snippets: { 'Header/Title': 'Exported' },
    snippetTranslations: { fr: { 'header/Title': 'Exporté' }, de: {} },
  };
  const apply = (settings, snippets) => applyPortalOverrides(source, { settings, snippets });
  assert.deepEqual(apply({ 'webapi/ITEM/enabled': 'false', added: 'x' }, {}).settings, {
    'Webapi/item/enabled': 'false',
    Theme: 'Source',
    added: 'x',
  });
  assert.deepEqual(apply({ theme: null, absent: null }, {}).settings, { 'Webapi/item/enabled': 'true' });
  // A setting bound to a secret keeps its name, by which inspection hides the value.
  assert.equal(apply({ 'service/key': 'local' }, {}).settings['Service/Key'], 'local');
  const { snippets, snippetTranslations } = apply({}, { 'HEADER/TITLE': 'Changed' });
  assert.deepEqual(snippets, { 'Header/Title': 'Changed' });
  assert.deepEqual(snippetTranslations, { fr: { 'header/Title': 'Changed' }, de: { 'Header/Title': 'Changed' } });
  assert.deepEqual(apply({}, { 'header/title': null }).snippetTranslations, { fr: {}, de: {} });
  // Two stored spellings, as a state that a person wrote can have: the exported one wins, else the one written last.
  assert.equal(apply({ Theme: 'exact', theme: 'other' }, {}).settings.Theme, 'exact');
  assert.equal(apply({ THEME: 'first', theme: 'last' }, {}).settings.Theme, 'last');
  assert.deepEqual(apply({ NEW: 'first', New: 'last' }, {}).settings.New, 'last');
  // An export with two spellings of one name: a lookup finds the first of them, so the override is given to both.
  const twice = applyPortalOverrides({ settings: { Theme: 'a', theme: 'b' } }, { settings: { theme: 'c' } });
  assert.deepEqual(twice.settings, { Theme: 'c', theme: 'c' });
});

test('the listing has one row per setting, whatever spelling its override was stored in', () => {
  const source = { settings: { Theme: 'Source', Kept: 'x' } };
  const rows = portalOverrideEntries(source, { settings: { theme: null, Added: 'new', added: 'newer' } }, 'settings');
  assert.deepEqual(
    rows.map(({ id, value, overridden, deleted }) => [id, value, overridden, deleted]),
    [
      ['Kept', 'x', false, false],
      ['Theme', null, true, true],
      ['added', 'newer', true, false],
    ],
  );
  const merged = mergePortalValues({ Theme: 'parent', Kept: 'x' }, { theme: 'persona' });
  assert.deepEqual(merged, { Kept: 'x', theme: 'persona' });
});

test('setSiteSetting and setSnippet take effect, and reset, in another letter case', async (t) => {
  const { app } = await setupPortalOverrides(t);
  const runtime = await connectRuntime({ origin: app.url });
  const items = async () =>
    (await fetch(app.url + '/_api/items', { headers: signInHeaders(app, 'person', { roles: ['Reader'] }) })).status;
  const home = async () => (await fetch(app.url + '/')).text();
  const send = async (method, route, body) =>
    fetch(`${app.url}/_sim/api${route}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  assert.equal(await items(), 200);
  assert.equal((await runtime.setSiteSetting('webapi/ITEM/enabled', 'false')).id, 'Webapi/item/enabled');
  assert.equal(await items(), 404);
  await runtime.setSnippet('greeting', 'Changed greeting');
  assert.match(await home(), /Changed greeting/);
  const listed = (await runtime.siteSettings()).filter(({ id }) => id.toLowerCase() === 'webapi/item/enabled');
  assert.deepEqual(
    listed.map(({ id, value, overridden }) => [id, value, overridden]),
    [['Webapi/item/enabled', 'false', true]],
  );
  const added = await send('POST', '/portal-settings', { name: 'WEBAPI/item/enabled', value: 'false' });
  assert.equal(added.status, 409);
  assert.equal((await (await fetch(`${app.url}/_sim/api/portal-settings/theme`)).json()).id, 'Theme');
  await runtime.resetSiteSetting('WEBAPI/ITEM/ENABLED');
  assert.equal(await items(), 200);
  await runtime.resetSnippet('GREETING');
  assert.match(await home(), /Source greeting/);
  assert.equal((await send('DELETE', '/portal-settings/theme')).status, 404);

  // A saved experiment is applied the same way.
  await runtime.saveExperiment({
    id: 'no-items',
    name: 'No items',
    portalOverrides: { settings: { 'webapi/item/enabled': 'false' } },
  });
  await runtime.applyExperiment('no-items');
  assert.equal(await items(), 404);
});
