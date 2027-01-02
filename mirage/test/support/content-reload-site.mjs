// An invented site with one record of every kind a content reload handles, a Solution table and seeded rows, for the tests
// that compare a content reload with a full one.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { nextRowVersion } from '../../lib/dataverse-changes.mjs';
import { withTestSigningKey } from './simulator-signing-key.mjs';
import { makeTemporaryDirectory, assertTemporaryDirectory, ownedFixture } from '../../testing/owned-fixture.mjs';
import { passFileTimes } from './file-times.mjs';

const id = (kind, number) => `${kind}000${number}-1111-4111-8111-111111111111`;
export const ID = {
  english: id('aaaa', 1),
  german: id('aaaa', 2),
  home: id('bbbb', 1),
  about: id('bbbb', 2),
  main: id('cccc', 1),
  shared: id('cccc', 2),
  page: id('dddd', 1),
  role: id('eeee', 1),
  permission: id('eeee', 2),
  form: id('ffff', 1),
};
const page = (key, name, url, parent) => ({
  [`portal/web-pages/${key}/${name}.webpage.yml`]: `adx_name: ${name}\nadx_title: ${name}\nadx_partialurl: ${url}\n${parent ? `adx_parentpageid: ${parent}\n` : ''}adx_pagetemplateid: ${ID.page}\nadx_isroot: true\nadx_webpageid: ${ID[key]}\n`,
  [`portal/web-pages/${key}/content-pages/${name}.en-US.webpage.yml`]: `adx_name: ${name}\nadx_title: ${name}\nadx_partialurl: ${url}\nadx_isroot: false\nadx_rootwebpageid: ${ID[key]}\nadx_webpagelanguageid: ${ID.english}\nadx_pagetemplateid: ${ID.page}\nadx_webpageid: ${ID[key].replace('-1111-', '-2222-')}\n`,
  [`portal/web-pages/${key}/content-pages/${name}.en-US.webpage.copy.html`]: `<h1>${name} copy</h1>`,
  [`portal/web-pages/${key}/content-pages/${name}.en-US.webpage.custom_javascript.js`]: `window.${key} = 1;\n`,
});
const attribute = (name, type) =>
  `<attribute PhysicalName="${name}"><Name>${name}</Name><LogicalName>${name}</LogicalName><Type>${type}</Type></attribute>`;

export const SITE = {
  'portal/website.yml': `adx_name: Contoso\nadx_websiteid: ${id('9999', 1)}\nadx_defaultlanguage: ${ID.english}\nadx_website_language: 1033\n`,
  'portal/websitelanguage.yml': `- adx_name: English\n  adx_websitelanguageid: ${ID.english}\n  adx_languagecode: en-US\n  adx_lcid: 1033\n- adx_name: German\n  adx_websitelanguageid: ${ID.german}\n  adx_languagecode: de-DE\n  adx_lcid: 1031\n`,
  'portal/webrole.yml': `- adx_name: Anonymous Users\n  adx_authenticatedusersrole: false\n  adx_anonymoususersrole: true\n  adx_webroleid: ${ID.role}\n`,
  'portal/sitesetting.yml': `- adx_name: Contoso/Banner\n  adx_value: first\n  adx_sitesettingid: ${id('7777', 1)}\n`,
  'portal/sitemarker.yml': `- adx_name: About\n  adx_pageid: ${ID.about}\n  adx_sitemarkerid: ${id('7777', 5)}\n`,
  'portal/table-permissions/Read.tablepermission.yml': `adx_entitypermissionid: ${ID.permission}\nadx_entityname: Read tasks\nadx_entitylogicalname: x_task\nadx_scope: 756150000\nadx_read: true\nadx_entitypermission_webrole:\n- ${ID.role}\n`,
  ...page('home', 'Home', '/'),
  ...page('about', 'About', 'about', ID.home),
  'portal/page-templates/Page.pagetemplate.yml': `adx_name: Page\nadx_type: 756150001\nadx_usewebsiteheaderandfooter: false\nadx_webtemplateid: ${ID.main}\nadx_pagetemplateid: ${ID.page}\n`,
  'portal/web-templates/main/Main.webtemplate.yml': `adx_name: Main\nadx_webtemplateid: ${ID.main}\n`,
  'portal/web-templates/main/Main.webtemplate.source.html':
    '<!doctype html><html><head><title>{{ page.title }}</title></head><body>{% include \'Shared\' %}<main>{{ page.adx_copy }}</main><b>{{ settings["Contoso/Banner"] }}</b><i>{{ snippets["Greeting"] }}</i><u>{{ sitemarkers["About"].url }}</u>{% fetchxml rows %}<fetch><entity name="x_task"><attribute name="x_name"/></entity></fetch>{% endfetchxml %}<output>{{ rows.results.entities.size }}:{{ rows.results.entities[0].x_name }}</output></body></html>',
  'portal/web-templates/shared/Shared.webtemplate.yml': `adx_name: Shared\nadx_webtemplateid: ${ID.shared}\n`,
  'portal/web-templates/shared/Shared.webtemplate.source.html': '<header>Shared one</header>',
  'portal/content-snippets/greeting/Greeting.en-US.contentsnippet.yml': `adx_name: Greeting\nadx_contentsnippetid: ${id('6666', 1)}\nadx_contentsnippetlanguageid: ${ID.english}\n`,
  'portal/content-snippets/greeting/Greeting.en-US.contentsnippet.value.html': 'Hello',
  'portal/web-files/app.js.webfile.yml': `adx_name: app.js\nadx_partialurl: app.js\nadx_parentpageid: ${ID.home}\nadx_webfileid: ${id('5555', 1)}\nfilename: app.js\nmimetype: application/javascript\n`,
  'portal/web-files/app.js': 'window.app = 1;\n',
  'portal/basic-forms/task/Task.basicform.yml': `adx_entityformid: ${ID.form}\nadx_name: Task\nadx_entityname: x_task\nadx_formname: Main\nadx_mode: 100000000\n`,
  'portal/basic-forms/task/Task.basicform.custom_javascript.js': 'window.form = 1;\n',
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'solution/Entities/x_task/Entity.xml': `<Entity><Name>x_task</Name><EntityInfo><entity Name="x_task"><EntitySetName>x_tasks</EntitySetName><PrimaryIdAttribute>x_taskid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes>${attribute('x_taskid', 'primarykey')}${attribute('x_name', 'nvarchar')}${attribute('x_note', 'nvarchar')}</attributes></entity></EntityInfo></Entity>`,
  'solution/Entities/x_task/FormXml/main/form.xml': `<systemform><formid>{${id('4444', 1)}}</formid><type>2</type><LocalizedNames><LocalizedName description="Main" languagecode="1033"/></LocalizedNames><form><tabs><tab name="general"><columns><column><sections><section><rows><row><cell><control datafieldname="x_name"/></cell></row></rows></section></sections></column></columns></tab></tabs></form></systemform>`,
};

/** The files of a second portal in `folder`: the same export with its own record ids. */
export const siblingPortal = (folder) =>
  Object.fromEntries(
    Object.entries(SITE)
      .filter(([name]) => name.startsWith('portal/'))
      .map(([name, content]) => [name.replace('portal', folder), content.replaceAll('-8111-', '-9111-')]),
  );

export async function writeSite(t, extra = {}) {
  const dir = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-mirage-content-reload-')));
  const owner = ownedFixture(t);
  owner.remove(async () => fs.rm(await assertTemporaryDirectory(dir), { recursive: true, force: true }));
  const write = async (name, text) => {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  };
  for (const [name, text] of Object.entries({ ...SITE, ...extra })) await write(name, text);
  // `tasks` are added to the state the start composed: an `initial` state would replace the exported permissions.
  const start = async (name, { tasks = [], ...options } = {}) => {
    passFileTimes(dir);
    const app = await createSimulator(
      withTestSigningKey({
        sourceDir: path.join(dir, 'portal'),
        solutionRoots: [path.join(dir, 'solution')],
        projectRoot: dir,
        stateFile: path.join(dir, name, 'state.json'),
        port: 0,
        watch: false,
        ...options,
      }),
    );
    owner.add(() => app.close());
    if (tasks.length)
      await app.store.transact(() => {
        const rows = tasks.map((row) => ({ ...row, versionnumber: nextRowVersion(app.store) }));
        (app.store.state.tables.x_task ??= []).push(...rows);
      });
    return app;
  };
  return { dir, write, start, read: (name) => fs.readFile(path.join(dir, name), 'utf8') };
}

const json = async (app, route) => (await fetch(app.url + route)).json();
export const reloadStatus = async (app) =>
  (await json(app, '/_sim/api/state?summary=1')).status.bootstrap.timings.lastReload ?? null;

/** Runs `edit` and answers the last reload once the watcher has reported it and no reload is pending. */
export async function editAndSettle(app, edit) {
  const before = await app.sourcesSettled();
  await edit();
  // A reload pass that ended after the edit, and nothing that the watcher reported is left to read.
  await app.sourcesSettled({ after: before.reloads });
  return reloadStatus(app);
}

// Ids, tokens, times and the process's own addresses differ between two runtimes on the same sources.
const text = (value) =>
  value
    .replace(/[0-9a-f]{64}/g, '<token>')
    .replace(/127\.0\.0\.1:\d+/g, '<origin>')
    .replace(/"revision":\d+|simulation\.revision=\d+/g, '<revision>')
    .replace(/<script data-paqvilo-mirage-runtime>[\s\S]*?<\/script>/, '<runtime>')
    .replace(/<div id="antiforgerytoken"[^>]*>|<input[^>]*__RequestVerificationToken[^>]*>/g, '<token>');
const ROUTES = ['/', '/about', '/info', '/old', '/app.js', '/de-DE/', '/_api/x_tasks?$select=x_name', '/_api/x_tasks'];

/** What a reload can change, without what differs between two runtimes: pages, rows, mappings, permissions, sources. */
export async function observed(app) {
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
export const equal = (actual, expected, label) => {
  for (const part of Object.keys(expected)) assert.deepEqual(actual[part], expected[part], `${label}: ${part}`);
};
