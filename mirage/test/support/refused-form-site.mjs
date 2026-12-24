import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../../testing/owned-fixture.mjs';

export const REFUSAL = 'Invented refusal: title too short.';

/**
 * A site whose start page shows one basic form of the table item, to insert or to edit the row item-1. A plug-in refuses a
 * title of fewer than three characters. `settings` are its site settings, `columns` more columns of the table, `fields` the
 * fields of the form and `tables` its rows.
 */
export async function startItemForm(
  t,
  { edit = false, settings, columns = {}, mappings = {}, tables, fields, ...options },
) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'refused-form-'));
  const files = {
    'website.yml': 'adx_websiteid: fixture-site\nadx_name: Invented refusals',
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: template',
    'Main.pagetemplate.yml':
      'adx_pagetemplateid: template\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: true',
    'Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'Main.webtemplate.source.html': '<form id="liquid_form">{% entityform name: "Item" %}</form>',
    'Item.basicform.yml': `adx_entityformid: item\nadx_name: Item\nadx_mode: ${edit ? 100000001 : 100000000}\nadx_recordidquerystringparametername: itemid`,
    'sitesetting.yml': settings
      .map(([name, value], index) => `- adx_sitesettingid: s${index}\n  adx_name: ${name}\n  adx_value: "${value}"`)
      .join('\n'),
  };
  for (const [name, source] of Object.entries(files)) await fs.writeFile(path.join(root, name), source);
  const app = await createSimulator({
    sourceDir: root,
    watch: false,
    ...options,
    initial: {
      mappings: {
        item: { entitySet: 'items', idColumn: 'itemid', fields: { title: { dataverseType: 'nvarchar' }, ...columns } },
        ...mappings,
      },
      tables,
      settings: { permissionMode: 'permissive' },
      // The local model of the recorded PreValidation step: an invented declarative rule that refuses a short title.
      plugins: [
        {
          id: 'short-title',
          entity: 'item',
          operations: ['create', 'update'],
          validate: [{ field: 'title', pattern: '^.{3,}', message: REFUSAL }],
        },
      ],
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identity: { roles: [] },
        live: {},
        endpoints: [],
        componentSchemas: { item: { entity: 'item', fields } },
      },
    },
  });
  ownedFixture(t).add(async () => {
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return app;
}

/** The site on Bootstrap 3 or 5; the title of its form is required. */
export async function refusedFormSite(t, { bootstrap, edit = false, observed }) {
  const app = await startItemForm(t, {
    edit,
    settings: [
      ['Site/BootstrapV5Enabled', String(bootstrap === 5)],
      ['Site/EnableCustomPluginError', 'true'],
    ],
    tables: { item: [{ itemid: 'item-1', title: 'Stored title' }] },
    fields: [{ name: 'title', type: 'text', label: 'Title', dataverseType: 'nvarchar', required: true }],
    ...(observed ? { observed } : {}),
  });
  return {
    app,
    route: edit ? '/?itemid=item-1' : '/',
    button: edit ? 'UpdateButton' : 'InsertButton',
    titles: () => app.store.snapshot().tables.item.map((row) => row.title),
  };
}
