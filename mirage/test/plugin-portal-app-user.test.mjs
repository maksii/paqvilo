// @test-kind observation: hosted F2 session (paqvilo-developer hosted-f2; state 3 runs a/b and e/f, state 0 re-runs s0n/s0q, callers.json): every portal Web API and form write reached the plug-in pipeline with UserId and InitiatingUserId the site's host application user ("# Portals-<site>"), which natively exists with the site; here the local one is created with the site when the runtime starts. Its name: one hosted environment's inventory, 2026-12-05, five website records each named "<site> - <subdomain>" (the subdomain in lowercase letters, digits and hyphens, for two of them no longer the site's current subdomain) and each with an application user "# Portals-<site>"; the rule is the narrowest those five satisfy (a trailing " - " followed only by such characters is dropped), no website name without that suffix was measured, so such a name is kept whole as before
// Invented schema and loopback fixture: a trusted pack's pluginSteps handler writes through its organization service
// on a Web API create and on a basic form create of a signed-in contact.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { assemblyXml, pluginId, stepXml, packSiteSimulator } from './plugin-fixture.mjs';
import { portalApplicationUserName } from '../lib/plugin-portal-caller.mjs';

const CONTACT = 'c0a00000-0000-4000-8000-000000000001',
  FORM = 'f0a00000-0000-4000-8000-000000000001';
const SEEN = Symbol.for('paqvilo.test.portal-app-user');

async function site(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-app-user-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'portal/website.yml': 'adx_websiteid: invented-site\nadx_name: Invented widgets - invented-widgets-7',
    'portal/Editor.webrole.yml': 'adx_webroleid: editor-role\nadx_name: Editor',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'portal/Home.webpage.copy.html': '<p>Invented widgets</p>',
    'portal/Webapi-enabled.sitesetting.yml':
      'adx_sitesettingid: api-enabled\nadx_name: Webapi/fx_widget/enabled\nadx_value: true',
    'portal/Webapi-fields.sitesetting.yml':
      'adx_sitesettingid: api-fields\nadx_name: Webapi/fx_widget/fields\nadx_value: fx_widgetid,fx_title',
    'portal/Create.basicform.yml': `adx_entityformid: ${FORM}\nadx_name: Create widget\nadx_entityname: fx_widget\nadx_mode: 100000000\n`,
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedPlugins</UniqueName></SolutionManifest></ImportExportXml>',
    'solution/PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.xml': assemblyXml,
    [`solution/SdkMessageProcessingSteps/${pluginId(3)}.xml`]: stepXml(3, { stage: 20 }),
    // The pack's handler writes through `service`, the step's UserId.
    'pack.mjs': `const seen = (globalThis[Symbol.for('paqvilo.test.portal-app-user')] ??= []);
export default {
  id: 'invented-portal-app-user',
  name: 'Invented portal application user',
  description: 'Owned pluginSteps handler fixture',
  matches: () => true,
  presets: () => ({}),
  pluginSteps: {
    '${pluginId(3)}': ({ target, service }) => {
      const id = service.create('fx_log', { fx_name: 'Logged ' + target.fx_title });
      seen.push({ title: target.fx_title, log: id, created: service.retrieve('fx_log', id) });
    },
  },
};
`,
  };
  const app = await packSiteSimulator(dir, files, 'invented-portal-app-user', {
    initial: {
      version: 1,
      mappings: {
        fx_widget: {
          entitySet: 'fx_widgets',
          idColumn: 'fx_widgetid',
          nameColumn: 'fx_title',
          fields: { fx_title: { type: 'string' } },
        },
        fx_log: {
          entitySet: 'fx_logs',
          idColumn: 'fx_logid',
          nameColumn: 'fx_name',
          fields: { fx_name: { type: 'string' } },
        },
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
      },
      tables: { fx_widget: [], fx_log: [], contact: [{ contactid: CONTACT, fullname: 'Ada Invented' }] },
      plugins: [],
      permissions: [
        { id: 'editor', entity: 'fx_widget', scope: 'global', operations: ['read', 'create'], roles: ['Editor'] },
      ],
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identity: { roles: [] },
        live: {},
        endpoints: [],
        componentSchemas: { [FORM]: { entity: 'fx_widget', fields: [{ name: 'fx_title' }] } },
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  return app;
}

const applicationUsers = (app) =>
  (app.store.snapshot().tables.systemuser ?? []).filter((row) => String(row.fullname ?? '').startsWith('# Portals-'));

test("a portal Web API and form write run their pack handler as the site's host application user, which exists with the site from start", async (t) => {
  const seen = (globalThis[SEEN] = []);
  t.after(() => delete globalThis[SEEN]);
  const app = await site(t);
  assert.equal(
    applicationUsers(app).length,
    1,
    'the host application user exists with the site before any portal write',
  );
  const session = signInHeaders(app, CONTACT, { roles: ['Editor'] });
  const headers = { ...session, __RequestVerificationToken: app.csrf, 'content-type': 'application/json' };

  const api = await fetch(`${app.url}/_api/fx_widgets`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ fx_title: 'From the Web API' }),
  });
  assert.equal(api.status, 204, await api.text());
  const form = await fetch(`${app.url}/__sim/forms/entityform/${FORM}/submit`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ values: { fx_title: 'From the form' } }),
  });
  assert.equal(form.status, 201, await form.text());

  const [appUser] = applicationUsers(app);
  assert.ok(appUser, 'the host application user exists after a portal write');
  assert.equal(applicationUsers(app).length, 1, 'the writes created no second application user');
  assert.equal(appUser.fullname, '# Portals-Invented widgets', 'the website name without its " - <subdomain>"');
  for (const [website, user] of [
    ['Invented widgets', '# Portals-Invented widgets'],
    ['Invented - widgets - invented-site', '# Portals-Invented - widgets'],
    ['Invented - Widgets', '# Portals-Invented - Widgets'],
    ['Invented - two words', '# Portals-Invented - two words'],
    ['Invented-widgets', '# Portals-Invented-widgets'],
    [' - invented', '# Portals- - invented'],
  ])
    assert.equal(portalApplicationUserName(website), user);
  assert.deepEqual(
    seen.map((call) => call.title),
    ['From the Web API', 'From the form'],
  );
  const logs = app.store.snapshot().tables.fx_log;
  assert.equal(logs.length, 2);
  for (const log of logs) {
    const createdBy = log.createdby?.id ?? log.createdby;
    assert.equal(String(createdBy).toLowerCase(), appUser.systemuserid, 'the handler ran as the application user');
  }
});
