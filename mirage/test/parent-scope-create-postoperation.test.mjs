// Invented schema and loopback fixture: a portal Web API create whose only Create grant is Parent scope through a child
// membership row that a synchronous PostOperation (stage 40) step of the same Create writes through its organization
// service. The pack's pluginSteps handler stands in for the registered step.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { assemblyXml, pluginId, stepXml, packSiteSimulator } from './plugin-fixture.mjs';

const CONTACT = 'c0b00000-0000-4000-8000-000000000001';
const SITE = '5a000000-0000-4000-8000-000000000001';
const MODE = Symbol.for('paqvilo.test.parent-scope-create-postoperation');

async function site(t, { leafOperations = ['read', 'create', 'append', 'appendTo'], observed } = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'parent-scope-post-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'portal/website.yml': 'adx_websiteid: invented-site\nadx_name: Invented projects',
    'portal/Editor.webrole.yml': 'adx_webroleid: editor-role\nadx_name: Editor',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'portal/Home.webpage.copy.html': '<p>Invented projects</p>',
    'portal/Webapi-enabled.sitesetting.yml':
      'adx_sitesettingid: api-enabled\nadx_name: Webapi/fx_widget/enabled\nadx_value: true',
    'portal/Webapi-fields.sitesetting.yml':
      'adx_sitesettingid: api-fields\nadx_name: Webapi/fx_widget/fields\nadx_value: fx_widgetid,fx_title,fx_site',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedPlugins</UniqueName></SolutionManifest></ImportExportXml>',
    'solution/PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.xml': assemblyXml,
    [`solution/SdkMessageProcessingSteps/${pluginId(3)}.xml`]: stepXml(3, { stage: 40 }),
    // The synchronous PostOperation step: an audit row, then (unless switched off) the caller's membership row.
    'pack.mjs': `const mode = () => globalThis[Symbol.for('paqvilo.test.parent-scope-create-postoperation')];
export default {
  id: 'invented-parent-scope-post',
  name: 'Invented parent-scope PostOperation',
  description: 'Owned pluginSteps handler fixture',
  matches: () => true,
  presets: () => ({}),
  pluginSteps: {
    '${pluginId(3)}': ({ target, service }) => {
      mode().calls++;
      service.create('fx_log', { fx_name: 'Created ' + target.fx_title });
      if (mode().member)
        service.create('fx_member', {
          fx_name: 'Member of ' + target.fx_title,
          fx_widget: { id: target.fx_widgetid, logical_name: 'fx_widget' },
          fx_contact: { id: '${CONTACT}', logical_name: 'contact' },
        });
    },
  },
};
`,
  };
  const app = await packSiteSimulator(dir, files, 'invented-parent-scope-post', {
    ...(observed ? { observed } : {}),
    initial: {
      version: 1,
      mappings: {
        fx_widget: {
          entitySet: 'fx_widgets',
          idColumn: 'fx_widgetid',
          nameColumn: 'fx_title',
          fields: { fx_title: { type: 'string' } },
          relationships: { fx_site: { entity: 'fx_site', from: 'fx_site', to: 'fx_siteid', many: false } },
        },
        fx_site: { entitySet: 'fx_sites', idColumn: 'fx_siteid', nameColumn: 'fx_name' },
        fx_member: {
          entitySet: 'fx_members',
          idColumn: 'fx_memberid',
          nameColumn: 'fx_name',
          fields: { fx_name: { type: 'string' } },
          relationships: {
            fx_widget: { entity: 'fx_widget', from: 'fx_widget', to: 'fx_widgetid', many: false },
            fx_contact: { entity: 'contact', from: 'fx_contact', to: 'contactid', many: false },
          },
        },
        fx_log: {
          entitySet: 'fx_logs',
          idColumn: 'fx_logid',
          nameColumn: 'fx_name',
          fields: { fx_name: { type: 'string' } },
        },
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
      },
      tables: {
        fx_widget: [],
        fx_site: [{ fx_siteid: SITE, fx_name: 'Invented site' }],
        fx_member: [],
        fx_log: [],
        contact: [{ contactid: CONTACT, fullname: 'Ada Invented' }],
      },
      plugins: [],
      permissions: [
        // The caller's own memberships (Contact scope) ...
        {
          id: 'member-root',
          entity: 'fx_member',
          scope: 'contact',
          field: 'fx_contact',
          operations: ['read'],
          roles: ['Editor'],
        },
        // ... are the only route to Create on the widget: Parent scope through the 1:N widget -> member relationship.
        {
          id: 'widget-leaf',
          entity: 'fx_widget',
          scope: 'parent',
          parentPermissionId: 'member-root',
          relationship: { entity: 'fx_member', from: 'fx_widgetid', to: 'fx_widget' },
          operations: leafOperations,
          roles: ['Editor'],
        },
        // The bound lookup's table: Global, so only the new widget's own grant depends on the membership row.
        {
          id: 'site-global',
          entity: 'fx_site',
          scope: 'global',
          operations: ['read', 'append', 'appendTo'],
          roles: ['Editor'],
        },
      ],
      settings: { permissionMode: 'enforce', associationPermissions: 'enforce' },
      simulator: { mode: 'local', pageMode: 'local', identity: { roles: [] }, live: {}, endpoints: [] },
    },
  });
  ownedFixture(t).add(() => app.close());
  return app;
}

const post = (app, title) =>
  fetch(`${app.url}/_api/fx_widgets`, {
    method: 'POST',
    headers: {
      ...signInHeaders(app, CONTACT, { roles: ['Editor'] }),
      __RequestVerificationToken: app.csrf,
      'content-type': 'application/json',
    },
    // The new widget binds a lookup: an association whose widget-side grant comes from the same Parent-scope permission.
    body: JSON.stringify({ fx_title: title, 'fx_site@odata.bind': `/fx_sites(${SITE})` }),
  });

// @test-kind observation: hosted Power Pages site (2026-12):a signed-in contact's portal Web API POST of a table whose only Create grant was Parent scope through a 1:N child membership table succeeded, where the membership row is written by a synchronous PostOperation Create step of the same table
test('a Parent-scope Create grant sees the membership row a synchronous PostOperation step writes', async (t) => {
  globalThis[MODE] = { member: true, calls: 0 };
  t.after(() => delete globalThis[MODE]);
  const app = await site(t);
  const response = await post(app, 'Joined');
  assert.equal(response.status, 204, await response.text());
  const tables = app.store.snapshot().tables;
  assert.deepEqual(
    tables.fx_widget.map((row) => row.fx_title),
    ['Joined'],
  );
  assert.equal(tables.fx_member.length, 1);
  assert.equal(
    String(tables.fx_member[0].fx_widget?.id ?? tables.fx_member[0].fx_widget),
    tables.fx_widget[0].fx_widgetid,
  );
  assert.equal(String(tables.fx_widget[0].fx_site?.id ?? tables.fx_widget[0].fx_site), SITE);
  assert.deepEqual(
    tables.fx_log.map((row) => row.fx_name),
    ['Created Joined'],
  );
});

// @test-kind security: privilege check: without the membership row the Parent-scope Create is still refused with the portal's create error, and the denial rolls back the primary row and every PostOperation SDK write
test('a Parent-scope Create that no PostOperation membership admits is refused and rolled back', async (t) => {
  const mode = (globalThis[MODE] = { member: false, calls: 0 });
  t.after(() => delete globalThis[MODE]);
  const app = await site(t);
  const response = await post(app, 'Stranger');
  const body = await response.text();
  assert.equal(response.status, 403, body);
  assert.equal(mode.calls, 1, 'the PostOperation step ran before the denial');
  const error = JSON.parse(body).error;
  assert.equal(error.code, '90040103');
  assert.equal(error.message, 'You don’t have permission to create records for fx_widget table.');
  const tables = app.store.snapshot().tables;
  assert.equal(tables.fx_widget.length, 0);
  assert.equal(tables.fx_member.length, 0);
  assert.equal(tables.fx_log.length, 0, 'the PostOperation SDK write rolls back with the denied create');
});

// @test-kind security: privilege check: observed.parentScopeUnboundCreate global-chain does not admit a Parent-scope Create whose Contact-rooted chain no PostOperation membership satisfies; the denial still rolls everything back
test('observed global-chain still refuses a Parent-scope Create that no PostOperation membership admits', async (t) => {
  const mode = (globalThis[MODE] = { member: false, calls: 0 });
  t.after(() => delete globalThis[MODE]);
  const app = await site(t, {
    observed: { parentScopeUnboundCreate: 'global-chain', evidence: 'Invented observation' },
  });
  const response = await post(app, 'Stranger');
  assert.equal(response.status, 403, await response.text());
  assert.equal(mode.calls, 1);
  const tables = app.store.snapshot().tables;
  assert.deepEqual([tables.fx_widget.length, tables.fx_member.length, tables.fx_log.length], [0, 0, 0]);
});

// @test-kind security: privilege check: a lookup binding whose widget-side Append/AppendTo grant is missing is still refused after the PostOperation step admits the create, with the portal's association error, and everything rolls back
test('a deferred lookup binding check without the Append grant is refused and rolled back', async (t) => {
  const mode = (globalThis[MODE] = { member: true, calls: 0 });
  t.after(() => delete globalThis[MODE]);
  const app = await site(t, { leafOperations: ['read', 'create'] });
  const response = await post(app, 'Unbindable');
  const body = await response.text();
  assert.equal(response.status, 403, body);
  assert.equal(mode.calls, 1, 'the PostOperation step ran before the denial');
  assert.equal(JSON.parse(body).error.code, '90040106');
  const tables = app.store.snapshot().tables;
  assert.equal(tables.fx_widget.length, 0);
  assert.equal(tables.fx_member.length, 0);
  assert.equal(tables.fx_log.length, 0);
});
