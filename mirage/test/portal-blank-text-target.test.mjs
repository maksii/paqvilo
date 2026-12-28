// Invented schema and loopback fixture: a portal /_api PATCH that sends a text column as '' (and another as null) to a
// table with a synchronous PostOperation Update step. The pack's pluginSteps handler records the Target it receives.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { assemblyXml, pluginId, stepXml, packSiteSimulator } from './plugin-fixture.mjs';

const CONTACT = 'c0b00000-0000-4000-8000-0000000000b1';
const WIDGET = 'f1000000-0000-4000-8000-0000000000b1';
const SEEN = Symbol.for('paqvilo.test.portal-blank-text-target');

async function site(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-blank-text-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'portal/website.yml': 'adx_websiteid: invented-site\nadx_name: Invented widgets',
    'portal/Editor.webrole.yml': 'adx_webroleid: editor-role\nadx_name: Editor',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'portal/Home.webpage.copy.html': '<p>Invented widgets</p>',
    'portal/Webapi-enabled.sitesetting.yml':
      'adx_sitesettingid: api-enabled\nadx_name: Webapi/fx_widget/enabled\nadx_value: true',
    'portal/Webapi-fields.sitesetting.yml':
      'adx_sitesettingid: api-fields\nadx_name: Webapi/fx_widget/fields\nadx_value: fx_widgetid,fx_title,fx_removed,fx_note',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedPlugins</UniqueName></SolutionManifest></ImportExportXml>',
    'solution/PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.xml': assemblyXml,
    [`solution/SdkMessageProcessingSteps/${pluginId(3)}.xml`]: stepXml(3, { message: 'Update', stage: 40 }),
    'pack.mjs': `export default {
  id: 'invented-portal-blank-text',
  name: 'Invented portal blank text',
  description: 'Owned pluginSteps handler fixture',
  matches: () => true,
  presets: () => ({}),
  pluginSteps: {
    '${pluginId(3)}': ({ target }) => {
      globalThis[Symbol.for('paqvilo.test.portal-blank-text-target')].push(structuredClone(target));
    },
  },
};
`,
  };
  const app = await packSiteSimulator(dir, files, 'invented-portal-blank-text', {
    initial: {
      version: 1,
      mappings: {
        fx_widget: {
          entitySet: 'fx_widgets',
          idColumn: 'fx_widgetid',
          nameColumn: 'fx_title',
          fields: {
            fx_title: { type: 'string' },
            fx_removed: { type: 'string', dataverseType: 'ntext' },
            fx_note: { type: 'string', dataverseType: 'nvarchar' },
          },
        },
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
      },
      tables: {
        fx_widget: [{ fx_widgetid: WIDGET, fx_title: 'Widget', fx_removed: 'a,b', fx_note: 'Note' }],
        contact: [{ contactid: CONTACT, fullname: 'Ada Invented' }],
      },
      plugins: [],
      permissions: [
        {
          id: 'widget-global',
          entity: 'fx_widget',
          scope: 'global',
          operations: ['read', 'update'],
          roles: ['Editor'],
        },
      ],
      settings: { permissionMode: 'enforce' },
      simulator: { mode: 'local', pageMode: 'local', identity: { roles: [] }, live: {}, endpoints: [] },
    },
  });
  ownedFixture(t).add(() => app.close());
  return app;
}

// @test-kind observation: Power Pages /_api writes reach the organization as SDK Entity values: a text column the client sends as
// '' is present in the Update Target as an empty string (source evidence: registered Update steps that read such a column
// with Target[...].ToString() behind only a Contains check run without fault on a hosted site whose client script PATCHes
// every such column as ''); null stays null; the row stores null for both
test("a portal PATCH that sends a text column as '' shows it as '' in the Update Target; null stays null", async (t) => {
  const seen = (globalThis[SEEN] = []);
  t.after(() => delete globalThis[SEEN]);
  const app = await site(t);
  const response = await fetch(`${app.url}/_api/fx_widgets(${WIDGET})`, {
    method: 'PATCH',
    headers: {
      ...signInHeaders(app, CONTACT, { roles: ['Editor'] }),
      __RequestVerificationToken: app.csrf,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ fx_title: 'Renamed', fx_removed: '', fx_note: null }),
  });
  assert.equal(response.status, 204, await response.text());
  assert.equal(seen.length, 1);
  assert.ok(Object.hasOwn(seen[0], 'fx_removed'));
  assert.equal(seen[0].fx_removed, '');
  assert.ok(Object.hasOwn(seen[0], 'fx_note'));
  assert.equal(seen[0].fx_note, null);
  const [row] = app.store.snapshot().tables.fx_widget;
  assert.equal(row.fx_title, 'Renamed');
  assert.equal(row.fx_removed, null);
  assert.equal(row.fx_note, null);
});
