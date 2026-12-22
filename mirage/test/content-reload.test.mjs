// @test-kind contract: Paqvilo's own source reload, documented in mirage/docs/bootstrap-and-sources.md: a content reload gives the state a full reload gives
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ID, editAndSettle, writeSite } from './support/content-reload-site.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const template = 'portal/web-templates/main/Main.webtemplate.source.html';
const about = 'portal/web-pages/about/content-pages/About.en-US.webpage';
const settings = 'portal/sitesetting.yml';
const permission = 'portal/table-permissions/Read.tablepermission.yml';
const snippet = 'portal/content-snippets/greeting/Greeting.en-US.contentsnippet';
const setting = (name, value, number) =>
  `- adx_name: ${name}\n  adx_value: ${value}\n  adx_sitesettingid: 7777000${number}-1111-4111-8111-111111111111\n`;

// Each edit, and the scope of the reload it must get: anything access, Solutions or presets read needs the full one.
const EDITS = [
  ['template content', 'portal-content', (s) => s.edit(template, (text) => text.replace('<main>', '<main class="x">'))],
  [
    'included template',
    'portal-content',
    (s) => s.edit('portal/web-templates/shared/Shared.webtemplate.source.html', () => '<header>Shared two</header>'),
  ],
  ['page copy', 'portal-content', (s) => s.edit(`${about}.copy.html`, () => '<h1>New copy</h1>')],
  ['page script', 'portal-content', (s) => s.edit(`${about}.custom_javascript.js`, () => 'window.about = 2;\n')],
  [
    'page YAML metadata',
    'portal-content',
    (s) => s.edit(`${about}.yml`, (text) => text.replace('adx_title: About', 'adx_title: About us')),
  ],
  ['snippet content', 'portal-content', (s) => s.edit(`${snippet}.value.html`, () => 'Welcome')],
  ['new snippet', 'portal-content', (s) => s.addSnippet('Late', ID.english, 'Late text')],
  ['language variant', 'portal-content', (s) => s.addSnippet('Greeting', ID.german, 'Hallo')],
  ['deleted snippet', 'portal-content', (s) => s.remove('portal/content-snippets/Late')],
  ['web file bytes', 'portal-content', (s) => s.edit('portal/web-files/app.js', () => 'window.app = 2;\n')],
  [
    'form script',
    'portal-content',
    (s) => s.edit('portal/basic-forms/task/Task.basicform.custom_javascript.js', () => 'window.form = 2;\n'),
  ],
  [
    'form metadata',
    null,
    (s) => s.edit('portal/basic-forms/task/Task.basicform.yml', (text) => `${text}adx_successmessage: Saved\n`),
  ],
  ['site marker', 'portal-content', (s) => s.edit('portal/sitemarker.yml', (text) => text.replace(ID.about, ID.home))],
  ['site setting', 'portal-content', (s) => s.edit(settings, (text) => text.replace('first', 'second'))],
  ['new site setting', 'portal-content', (s) => s.edit(settings, (text) => text + setting('Contoso/Other', 'x', 2))],
  [
    'Web API setting',
    'full',
    (s) =>
      s.edit(
        settings,
        (text) => text + setting('Webapi/x_task/enabled', 'true', 3) + setting('Webapi/x_task/fields', 'x_name', 4),
      ),
  ],
  ['renamed page', null, (s) => s.renameAbout()],
  [
    'renamed template file',
    'portal-content',
    (s) => s.rename('portal/web-templates/shared', 'portal/web-templates/common'),
  ],
  ['permission', 'full', (s) => s.edit(permission, (text) => text.replace('adx_read: true', 'adx_read: false'))],
  [
    'permission restored',
    'full',
    (s) => s.edit(permission, (text) => text.replace('adx_read: false', 'adx_read: true')),
  ],
  [
    'web role',
    'full',
    (s) =>
      s.edit(
        'portal/webrole.yml',
        (text) => `${text}- adx_name: Extra\n  adx_webroleid: eeee0009-1111-4111-8111-111111111111\n`,
      ),
  ],
  [
    'Solution file',
    'full',
    (s) =>
      s.edit('solution/Entities/x_task/Entity.xml', (text) =>
        text.replace('<Name>x_note</Name>', '<Name>x_note</Name><MaxLength>50</MaxLength>'),
      ),
  ],
  [
    'several files at once',
    'portal-content',
    async (s) => {
      await s.edit(template, (text) => text.replace('<b>', '<b class="y">'));
      await s.edit(`${snippet}.value.html`, () => 'Bye');
    },
  ],
  [
    'template and permission at once',
    'full',
    async (s) => {
      await s.edit(template, (text) => text.replace('<i>', '<i class="z">'));
      await s.edit(permission, (text) => text.replace('Read tasks', 'Read all tasks'));
    },
  ],
];

function actions({ dir, write, read }) {
  const at = (name) => path.join(dir, name);
  const edit = async (name, change) => write(name, change(await read(name)));
  return {
    edit,
    rename: (from, to) => fs.rename(at(from), at(to)),
    remove: (name) => fs.rm(at(name), { recursive: true }),
    async addSnippet(name, language, text) {
      const code = language === ID.german ? 'de-DE' : 'en-US',
        number = language === ID.german ? 3 : 4;
      const base = `portal/content-snippets/${name}/${name}.${code}.contentsnippet`;
      await write(`${base}.value.html`, text);
      await write(
        `${base}.yml`,
        `adx_name: ${name}\nadx_contentsnippetid: 6666000${number}-1111-4111-8111-111111111111\nadx_contentsnippetlanguageid: ${language}\n`,
      );
    },
    async renameAbout() {
      for (const name of ['portal/web-pages/about/About.webpage.yml', `${about}.yml`])
        await edit(name, (text) => text.replace('adx_partialurl: about', 'adx_partialurl: info'));
    },
  };
}

// Ids, tokens, times and the process's own addresses differ between two runtimes on the same sources.
const text = (value) =>
  value
    .replace(/[0-9a-f]{64}/g, '<token>')
    .replace(/127\.0\.0\.1:\d+/g, '<origin>')
    .replace(/"revision":\d+|simulation\.revision=\d+/g, '<revision>')
    .replace(/<script data-paqvilo-mirage-runtime>[\s\S]*?<\/script>/, '<runtime>')
    .replace(/<div id="antiforgerytoken"[^>]*>|<input[^>]*__RequestVerificationToken[^>]*>/g, '<token>');
const ROUTES = ['/', '/about', '/info', '/app.js', '/de-DE/', '/_api/x_tasks?$select=x_name', '/_api/x_tasks'];

async function observed(app) {
  const pages = {};
  for (const route of ROUTES) {
    const response = await fetch(app.url + route);
    pages[route] = [response.status, text(await response.text())];
  }
  const { tables, mappings, permissions, settings: values, presets } = structuredClone(app.store.state);
  for (const row of Object.values(tables).flat())
    for (const name of [
      'createdon',
      'modifiedon',
      'versionnumber',
      '@odata.etag',
      'overriddencreatedon',
      'organizationid',
    ])
      delete row[name];
  const { sourceFingerprint, website } = await (await fetch(app.url + '/_sim/api/status')).json();
  return JSON.parse(
    JSON.stringify({
      pages,
      tables,
      mappings,
      permissions,
      values,
      presets,
      sourceFingerprint,
      website,
      portal: app.portal,
    }),
  );
}
const equal = (actual, expected, label) => {
  for (const part of Object.keys(expected)) assert.deepEqual(actual[part], expected[part], `${label}: ${part}`);
};
const TASKS = () => [{ x_taskid: '33330001-1111-4111-8111-111111111111', x_name: 'First task' }];

test(
  'a content reload and a full reload of the same edits give the same pages, rows, permissions and fingerprint',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const site = await writeSite(t);
    const watched = await site.start('watched', { watch: true, tasks: TASKS() });
    const full = await site.start('full', { tasks: TASKS() });
    const steps = actions(site);
    // The first full reload of a runtime adds platform rows that its start does not have, without any edit.
    await Promise.all([watched.reload(), full.reload()]);
    equal(await observed(watched), await observed(full), 'start');
    const scopes = [];
    for (const [name, expected, edit] of EDITS) {
      const last = await editAndSettle(watched, () => edit(steps));
      await full.reload();
      equal(await observed(watched), await observed(full), name);
      scopes.push([name, last.scope]);
      if (expected) assert.equal(last.scope, expected, name);
    }
    t.diagnostic(JSON.stringify(scopes));
    const { pages } = await observed(watched);
    assert.match(pages['/'][1], /Shared two.*<b class="y">second.*<i class="z">Bye.*<output>1:First task/s);
    assert.deepEqual(
      [pages['/about'][0], pages['/info'][0], pages['/_api/x_tasks?$select=x_name'][0]],
      [404, 200, 200],
    );
    // What was kept in memory only is derived again by a start: a restart on the saved state gives the same.
    const before = await observed(watched);
    await watched.close();
    equal(await observed(await site.start('watched')), before, 'restart');
  },
);
