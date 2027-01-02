// @test-kind tooling: portal-matrix is a repository CLI, and this file checks its argument parsing and stage selection
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { text } from 'node:stream/consumers';
import { importPortal, COMPONENT_KINDS } from '../lib/importer.mjs';
import {
  COMPONENT_TYPES,
  componentRequests,
  pageComponentKinds,
  classifyMissingIncludes,
  compareImport,
  censusSummary,
  exportCensus,
  formatMatrix,
  matrixProblems,
  parseArgs,
  portalMatrix,
} from '../portal-matrix.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { renderSweep } from '../render-sweep.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

async function tree(t, files) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-matrix-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  return dir;
}

const ROLE_AUTHENTICATED = '0f1a2b3c-0000-4000-8000-000000000001';
const ROLE_ANONYMOUS = '0f1a2b3c-0000-4000-8000-000000000002';
/** PAC standard layout: active, inactive, orphaned and duplicated records of the modelled kinds. */
const standardExport = {
  'website.yml':
    'adx_websiteid: site\nadx_name: Standard\nadx_headerwebtemplateid: header\nadx_footerwebtemplateid: footer\nadx_defaultlanguage: english',
  'websitelanguage.yml': '- adx_websitelanguageid: english\n  adx_name: English\n',
  'webrole.yml': [
    `- adx_webroleid: ${ROLE_AUTHENTICATED}`,
    '  adx_name: Authenticated Users',
    '  adx_authenticatedusersrole: true',
    '  adx_anonymoususersrole: false',
    `- adx_webroleid: ${ROLE_ANONYMOUS}`,
    '  adx_name: Anonymous Users',
    '  adx_authenticatedusersrole: false',
    '  adx_anonymoususersrole: true',
    '',
  ].join('\n'),
  'web-pages/home/Home.webpage.yml':
    'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: main',
  'web-pages/work/Work.webpage.yml':
    'adx_webpageid: work\nadx_name: Work\nadx_isroot: true\nadx_parentpageid: home\nadx_partialurl: work\nadx_pagetemplateid: main',
  'web-pages/work/content-pages/Work.en-US.webpage.yml':
    'adx_webpageid: work-en\nadx_name: Work\nadx_isroot: false\nadx_rootwebpageid: work\nadx_webpagelanguageid: english\nadx_partialurl: work',
  'web-pages/work/content-pages/Work.en-US.webpage.copy.html': "<p>{{ snippets['Label'] }}</p>",
  'web-pages/orphan/Orphan.webpage.yml':
    'adx_webpageid: orphan\nadx_name: Orphan\nadx_isroot: true\nadx_parentpageid: missing-parent\nadx_partialurl: orphan\nadx_pagetemplateid: main',
  'web-pages/retired/Retired.webpage.yml':
    'adx_webpageid: retired\nadx_name: Retired\nadx_isroot: true\nadx_parentpageid: home\nadx_partialurl: retired\nadx_pagetemplateid: main\nstatecode: 1\nstatuscode: 2',
  'page-templates/Main.pagetemplate.yml':
    'adx_pagetemplateid: main\nadx_name: Main\nadx_usewebsiteheaderandfooter: true\nadx_webtemplateid: content',
  'web-templates/header/Header.webtemplate.yml': 'adx_webtemplateid: header\nadx_name: Header',
  'web-templates/header/Header.webtemplate.source.html': "<header>{{ snippets['Greeting'] }}</header>",
  'web-templates/footer/Footer.webtemplate.yml': 'adx_webtemplateid: footer\nadx_name: Footer',
  'web-templates/footer/Footer.webtemplate.source.html':
    "<footer>{% include 'Absent Template' %}{% include 'Old' %}</footer>",
  'web-templates/content/Content.webtemplate.yml': 'adx_webtemplateid: content\nadx_name: Content',
  'web-templates/content/Content.webtemplate.source.html': "{% include 'Page Copy' %}",
  'web-templates/old/Old.webtemplate.yml': 'adx_webtemplateid: old\nadx_name: Old\nstatecode: 1',
  'web-templates/old/Old.webtemplate.source.html': '<p>old</p>',
  'content-snippets/greeting/Greeting.contentsnippet.yml': 'adx_contentsnippetid: greeting\nadx_name: Greeting',
  'content-snippets/greeting/Greeting.contentsnippet.value.html': 'Hello',
  'content-snippets/label/Label.en-US.contentsnippet.yml':
    'adx_contentsnippetid: label-en\nadx_name: Label\nadx_contentsnippetlanguageid: english',
  'content-snippets/label/Label.en-US.contentsnippet.value.html': 'Label',
  'content-snippets/label/Label.fr-FR.contentsnippet.yml':
    'adx_contentsnippetid: label-fr\nadx_name: Label\nadx_contentsnippetlanguageid: french',
  'content-snippets/label/Label.fr-FR.contentsnippet.value.html': 'Libellé',
  'sitesetting.yml': [
    '- adx_sitesettingid: s1',
    '  adx_name: Search/Enabled',
    "  adx_value: 'false'",
    '- adx_sitesettingid: s2',
    '  adx_name: Search/Enabled',
    "  adx_value: 'true'",
    '- adx_sitesettingid: s3',
    '  adx_name: Retired/Setting',
    '  adx_value: x',
    '  statecode: 1',
    '- adx_sitesettingid: s4',
    '  adx_name: Webapi/contact/enabled',
    "  adx_value: 'true'",
    '- adx_sitesettingid: s5',
    '  adx_name: Webapi/contact/fields',
    '  adx_value: contactid,fullname',
    '',
  ].join('\n'),
  'web-files/app.js.webfile.yml':
    'adx_webfileid: app\nadx_name: app.js\nadx_partialurl: app.js\nadx_parentpageid: home\nfilename: app.js',
  'web-files/app.js': 'window.app = 1;',
  'web-files/missing.js.webfile.yml':
    'adx_webfileid: missing\nadx_name: missing.js\nadx_partialurl: missing.js\nadx_parentpageid: home\nfilename: missing.js',
  'weblink-sets/primary-a/Primary-a.en-US.weblinkset.yml': 'adx_weblinksetid: set-a\nadx_name: Primary',
  'weblink-sets/primary-a/Primary-a.en-US.weblinkset.weblink.yml': [
    '- adx_weblinkid: link-a1',
    '  adx_name: A1',
    '  adx_weblinksetid: set-a',
    '  adx_pageid: home',
    '- adx_weblinkid: link-a2',
    '  adx_name: A2',
    '  adx_weblinksetid: set-a',
    '  adx_pageid: work',
    '',
  ].join('\n'),
  'weblink-sets/primary-b/Primary-b.en-US.weblinkset.yml': 'adx_weblinksetid: set-b\nadx_name: Primary',
  'weblink-sets/primary-b/Primary-b.en-US.weblinkset.weblink.yml':
    '- adx_weblinkid: link-b1\n  adx_name: B1\n  adx_weblinksetid: set-b\n  adx_pageid: home\n',
  'redirect.yml': '- adx_redirectid: r1\n  adx_name: Old home\n  adx_inboundurl: old-home\n  adx_webpageid: home\n',
  'urlhistory.yml': '- adx_urlhistoryid: u1\n  adx_name: /previous-work/\n  adx_webpageid: work\n',
  'polls/poll/Poll.poll.yml': 'adx_pollid: poll\nadx_name: Poll',
  // Restrict Read on /work/ for Authenticated Users: anonymous visitors are sent to sign-in.
  'webpagerule.yml': [
    '- adx_webpageaccesscontrolruleid: work-rule',
    '  adx_name: Work restricted',
    '  adx_webpageid: work',
    '  adx_right: 2',
    '  adx_scope: 1',
    '  adx_webpageaccesscontrolrule_webrole:',
    `  - ${ROLE_AUTHENTICATED}`,
    '',
  ].join('\n'),
  'table-permissions/contact.tablepermission.yml': [
    'adx_entitypermissionid: contact-read',
    'adx_entityname: Contacts',
    'adx_entitylogicalname: contact',
    'adx_scope: 756150000',
    'adx_read: true',
    'adx_entitypermission_webrole:',
    `- ${ROLE_AUTHENTICATED}`,
    '',
  ].join('\n'),
};

function component(id, type, name, content, extra = '', statecode = 0) {
  const encode = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<powerpagecomponent powerpagecomponentid="${id}"><content>${encode(JSON.stringify(content))}</content><name>${name}</name><powerpagecomponenttype>${type}</powerpagecomponenttype>${extra}<statecode>${statecode}</statecode></powerpagecomponent>`;
}
const LANGUAGE =
  '<powerpagesitelanguageid><powerpagesitelanguageid>lang-en</powerpagesitelanguageid></powerpagesitelanguageid>';
/** Enhanced data model layout: documented component types, site and site-language assets. */
const enhancedExport = {
  'Assets/powerpagesites.xml':
    '<powerpagesites><powerpagesite powerpagesiteid="enhanced-site"><content>{"defaultlanguage":"lang-en","website_language":1033}</content><name>Enhanced</name><statecode>0</statecode></powerpagesite></powerpagesites>',
  'Assets/powerpagesitelanguages.xml':
    '<powerpagesitelanguages><powerpagesitelanguage powerpagesitelanguageid="lang-en"><content>{"systemlanguage":1033}</content><name>English</name><languagecode>en-US</languagecode><statecode>0</statecode></powerpagesitelanguage></powerpagesitelanguages>',
  'powerpagecomponents/home/powerpagecomponent.xml': component('home', 2, 'Home', {
    isroot: true,
    partialurl: '/',
    pagetemplateid: 'main',
  }),
  'powerpagecomponents/home-en/powerpagecomponent.xml': component(
    'home-en',
    2,
    'Home',
    { isroot: false, rootwebpageid: 'home', partialurl: '/', copy: '<p>Welcome {{ user.fullname }}</p>' },
    LANGUAGE,
  ),
  'powerpagecomponents/main/powerpagecomponent.xml': component('main', 6, 'Main', {
    webtemplateid: 'layout',
    usewebsiteheaderandfooter: false,
  }),
  'powerpagecomponents/layout/powerpagecomponent.xml': component('layout', 8, 'Layout', {
    source: "<main>{% include 'Page Copy' %}</main>",
  }),
  'powerpagecomponents/role-auth/powerpagecomponent.xml': component(ROLE_AUTHENTICATED, 11, 'Authenticated Users', {
    authenticatedusersrole: true,
    anonymoususersrole: false,
  }),
  'powerpagecomponents/role-anon/powerpagecomponent.xml': component(ROLE_ANONYMOUS, 11, 'Anonymous Users', {
    authenticatedusersrole: false,
    anonymoususersrole: true,
  }),
  'powerpagecomponents/redirect/powerpagecomponent.xml': component('redirect', 30, 'Old home', {
    inboundurl: 'old-home',
    webpageid: 'home',
    statuscode: 301,
  }),
  'powerpagecomponents/profile/powerpagecomponent.xml': component('profile', 28, 'Contact columns', {
    tablename: 'contact',
    allcolumnpermissions: '746610001',
    adx_columnpermissionprofile_webrole: [ROLE_AUTHENTICATED],
  }),
  'powerpagecomponents/permission/powerpagecomponent.xml': component('permission', 18, 'Contacts', {
    entitylogicalname: 'contact',
    entityname: 'Contacts',
    scope: 756150000,
    read: true,
    adx_entitypermission_webrole: [ROLE_AUTHENTICATED],
  }),
  'powerpagecomponents/setting/powerpagecomponent.xml': component('setting', 9, 'Webapi/contact/enabled', {
    value: 'true',
  }),
  'powerpagecomponents/fields/powerpagecomponent.xml': component('fields', 9, 'Webapi/contact/fields', {
    value: 'contactid,fullname',
  }),
  'powerpagecomponents/file/powerpagecomponent.xml': component(
    'file',
    3,
    'app.js',
    { partialurl: 'app.js', parentpageid: 'home' },
    '<filecontent mimetype="application/javascript">app.js</filecontent>',
  ),
  'powerpagecomponents/file/filecontent/app.js': 'window.enhanced = 1;',
  'powerpagecomponents/retired/powerpagecomponent.xml': component('retired', 8, 'Retired', { source: 'x' }, '', 1),
};

test('census counts standard export records by kind, state, name and attachment without the importer', async (t) => {
  const census = await exportCensus(await tree(t, standardExport));
  assert.equal(census.format, 'standard');
  assert.deepEqual(census.pages.roots, { total: 4, active: 3 });
  assert.deepEqual(census.pages.content, { total: 1, active: 1 });
  assert.deepEqual(
    { total: census.kinds.webtemplate.total, active: census.kinds.webtemplate.active },
    { total: 4, active: 3 },
  );
  assert.equal(census.kinds.contentsnippet.active, 3);
  assert.equal(census.kinds.contentsnippet.activeNames.size, 2);
  assert.equal(census.kinds.sitesetting.active, 4);
  assert.equal(census.kinds.sitesetting.activeNames.size, 3);
  assert.equal(census.kinds.webpageaccesscontrolrule.active, 1);
  assert.equal(census.webFiles.active, 2);
  assert.deepEqual(
    census.webFiles.attachmentMissing.map((item) => item.name),
    ['missing.js'],
  );
  assert.equal(census.kinds.weblink.active, 3);
  assert.equal(census.kinds.weblinkset.activeNames.size, 1);
  assert.equal(census.kinds.poll.total, 1);
  assert.deepEqual(census.webTemplates.map(({ name, active }) => [name, active]).sort(), [
    ['Content', true],
    ['Footer', true],
    ['Header', true],
    ['Old', false],
  ]);
  const summary = censusSummary(census);
  assert.equal(summary.kinds.webpage.total, 5);
  assert.equal(summary.pages.activeRootsWithoutActiveContent, 2);
  assert.doesNotThrow(() => JSON.stringify(summary));
});

test('census reads enhanced components by documented type, site languages and language-tagged records', async (t) => {
  const census = await exportCensus(await tree(t, enhancedExport));
  assert.equal(census.format, 'enhanced');
  assert.equal(COMPONENT_TYPES[30], 'redirect');
  assert.equal(census.kinds.redirect.total, 1);
  assert.equal(census.kinds.columnpermissionprofile.total, 1);
  assert.deepEqual(census.pages.roots, { total: 1, active: 1 });
  assert.deepEqual(census.pages.content, { total: 1, active: 1 });
  assert.deepEqual(
    { total: census.kinds.webtemplate.total, active: census.kinds.webtemplate.active },
    { total: 2, active: 1 },
  );
  assert.equal(census.siteLanguages.active, 1);
  assert.deepEqual(census.siteLanguages.names, ['English']);
  assert.deepEqual(census.languageTagged, { webpage: 1 });
  assert.equal(census.website.name, 'Enhanced');
  assert.deepEqual(census.webFiles.attachmentMissing, []);
  assert.deepEqual(census.unknownTypes, {});
});

test('import comparison explains standard losses by diagnostics and reports link sets that share a name', async (t) => {
  const dir = await tree(t, standardExport);
  const census = await exportCensus(dir);
  const portal = await importPortal(dir);
  const comparison = compareImport(census, portal);
  const row = (kind) => comparison.rows.find((item) => item.kind === kind);
  assert.deepEqual(comparison.unexplained, []);
  assert.deepEqual([row('webpage').expected, row('webpage').imported], [3, 2]);
  assert.match(row('webpage').explained[0].reason, /page-hierarchy/);
  assert.deepEqual([row('webtemplate').expected, row('webtemplate').imported], [3, 3]);
  assert.deepEqual([row('contentsnippet').expected, row('contentsnippet').imported], [2, 2]);
  assert.deepEqual([row('sitesetting').expected, row('sitesetting').imported], [3, 3]);
  assert.deepEqual([row('webfile').expected, row('webfile').imported, row('webfile').explained[0].count], [2, 1, 1]);
  assert.equal(row('weblink').expected, 3);
  assert.equal(row('weblink').imported + row('weblink').explained.reduce((sum, item) => sum + item.count, 0), 3);
  // Every active link set is reachable by ID; sets that share a name are a note (WEBLINK_SET_NAME_SHARED).
  assert.equal(row('weblink').imported, 3);
  assert.deepEqual(comparison.limitations, []);
  assert.match(comparison.notes.find((item) => item.kind === 'weblinkset').reason, /Primary/);
  for (const kind of ['redirect', 'urlhistory', 'websitelanguage', 'webrole', 'tablepermission'])
    assert.equal(row(kind).unexplained, 0, kind);
  assert.deepEqual(
    comparison.notModelled.map((item) => item.kind),
    ['poll'],
  );
});

test('import comparison flags model losses no diagnostic explains', async (t) => {
  const dir = await tree(t, standardExport);
  const census = await exportCensus(dir);
  const portal = await importPortal(dir);
  const lossy = { ...portal, pages: portal.pages.slice(1), redirects: [] };
  const comparison = compareImport(census, lossy);
  assert.deepEqual(
    comparison.unexplained.map(({ kind, unexplained }) => [kind, unexplained]),
    [
      ['webpage', 1],
      ['redirect', 1],
    ],
  );
});

test('enhanced comparison measures every documented component type against the imported model', async (t) => {
  const dir = await tree(t, enhancedExport);
  const census = await exportCensus(dir);
  const portal = await importPortal(dir);
  const comparison = compareImport(census, portal);
  const row = (kind) => comparison.rows.find((item) => item.kind === kind);
  const counts = (kind) => [row(kind).expected, row(kind).imported, row(kind).unexplained];
  for (const kind of ['redirect', 'websitelanguage', 'columnpermissionprofile', 'webpage', 'webfile'])
    assert.deepEqual(counts(kind), [1, 1, 0], kind);
  assert.deepEqual(comparison.unexplained, []);
  assert.deepEqual(comparison.unrecognizedComponentTypes, []);
});

test('enhanced census and importer share every canonical component kind, including flows and server logic', async (t) => {
  assert.equal(COMPONENT_TYPES, COMPONENT_KINDS);
  assert.equal(COMPONENT_TYPES[33], 'cloudflowconsumer');
  assert.equal(COMPONENT_TYPES[35], 'serverlogic');
  const files = { ...enhancedExport };
  for (const [type, kind] of Object.entries(COMPONENT_TYPES)) {
    files[`powerpagecomponents/catalogue-${type}/powerpagecomponent.xml`] = component(
      `catalogue-${type}`,
      type,
      `Catalogue ${kind}`,
      {},
    );
  }
  const dir = await tree(t, files);
  const census = await exportCensus(dir),
    portal = await importPortal(dir);
  assert.deepEqual(census.unknownTypes, {});
  for (const [type, kind] of Object.entries(COMPONENT_TYPES)) {
    assert.ok(census.kinds[kind]?.total > 0, kind);
    assert.equal(portal.records.find((record) => record.id === `catalogue-${type}`)?.kind, kind);
  }
  const comparison = compareImport(census, portal);
  const logic = comparison.rows.find((row) => row.kind === 'serverlogic');
  assert.deepEqual([logic.expected, logic.imported, logic.unexplained], [1, 1, 0]);
  assert.equal(
    comparison.notModelled.some((row) => row.kind === 'serverlogic'),
    false,
  );
  assert.deepEqual(comparison.unrecognizedComponentTypes, []);
});

test('missing includes are classified as absent, inactive or present but unresolved', () => {
  const templates = [
    { name: 'Old', active: false, file: 'old.yml' },
    { name: 'Present', active: true, file: 'present.yml' },
  ];
  assert.deepEqual(
    classifyMissingIncludes(['Absent', 'old', 'Present'], templates).map(({ name, classification, caseDiffers }) => [
      name,
      classification,
      Boolean(caseDiffers),
    ]),
    [
      ['Absent', 'absent-from-export', false],
      ['old', 'inactive-in-export', true],
      ['Present', 'present-not-resolved', false],
    ],
  );
});

test('arguments select project portals, stages, personas and per-portal presets', () => {
  const options = parseArgs([
    '--project',
    'p.yml',
    '--portal',
    'a,b',
    '--only',
    'import,liquid',
    '--personas',
    'all-roles',
    '--preset',
    'a=demo',
    '--limit',
    '5',
    '--path',
    '/x/',
    '--strict',
  ]);
  assert.equal(options.project, 'p.yml');
  assert.deepEqual(options.portals, ['a', 'b']);
  assert.deepEqual(options.only, ['import', 'liquid']);
  assert.deepEqual(options.personas, ['all-roles']);
  assert.deepEqual(options.presets, { a: 'demo' });
  assert.equal(options.limit, 5);
  assert.equal(options.pathPrefix, '/x/');
  assert.equal(options.strict, true);
  assert.deepEqual(parseArgs(['--sites', 'sample, second', '--env', 'second=test']).env, { second: 'test' });
  assert.throws(() => parseArgs(['--project', 'p.yml', '--sites', 'sample']), /one of --project, --sites or --samples/);
  assert.deepEqual(parseArgs(['--samples', 'R2', '--portal', 'pps-a']).portals, ['pps-a']);
  assert.throws(() => parseArgs(['--sites', 'sample', '--portal', 'a']), /--portal selects portals of --project/);
  assert.throws(() => parseArgs(['--preset', 'demo']), /PORTAL=NAME/);
  assert.throws(() => parseArgs(['--limit', '0']), /positive integer/);
  assert.throws(() => parseArgs(['--project']), /requires a value/);
});

test('--only and --skip name only known stages, and a selection that leaves nothing is refused before any stage runs', async () => {
  await assert.rejects(portalMatrix({ skip: ['sweeep'] }), /Unknown stage 'sweeep'/);
  await assert.rejects(portalMatrix({ only: ['import'], skip: ['import'] }), {
    message: 'No stage selected: --only and --skip leave nothing to run.',
  });
});

test('problems and Markdown name unexplained imports, failed requests and failed serve checks', () => {
  const matrix = {
    generatedAt: '2026-01-01T00:00:00.000Z',
    platform: 'test',
    node: 'v22',
    durationMs: 1000,
    input: { project: 'p.yml', version: 2, solutionOrder: 'derived' },
    stages: ['import', 'sweep', 'runtime'],
    personas: ['anonymous', 'all-roles'],
    sweepScope: { state: 'fresh bootstrap', limit: null, pathPrefix: null },
    portals: [
      {
        id: 'one',
        sourceDir: 'C:/one',
        solutionRoots: [],
        errors: [{ stage: 'liquid', message: 'boom' }],
        import: {
          format: 'enhanced',
          website: { name: 'One' },
          comparison: {
            rows: [
              {
                kind: 'redirect',
                label: 'redirects',
                expected: 2,
                imported: 0,
                difference: 2,
                explained: [],
                unexplained: 2,
              },
            ],
            notModelled: [],
            unrecognizedComponentTypes: [{ kind: 'component:30', documented: 'redirect', records: 2 }],
            unexplained: [{ kind: 'redirect', expected: 2, imported: 0, unexplained: 2 }],
            limitations: [],
          },
          diagnostics: {},
        },
        sweep: {
          runs: [
            {
              persona: 'anonymous',
              identity: null,
              pages: 1,
              requests: 1,
              byStatus: { 500: 1 },
              liquidErrorPages: [{ url: '/', messages: ['Liquid error: x'] }],
              liquidDiagnosticCounts: {},
              injectedNonDocuments: [],
              failures: [{ url: '/', status: 500, failure: null }],
            },
            {
              persona: 'all-roles',
              identity: { authenticated: true, roles: ['A', 'B'] },
              pages: 1,
              requests: 1,
              byStatus: { 200: 1 },
              liquidErrorPages: [],
              liquidDiagnosticCounts: {},
              injectedNonDocuments: [],
              failures: [],
            },
          ],
        },
        runtime: {
          coldStartMs: 1500,
          warmStartMs: 500,
          webApiProbe: { identity: 'anonymous', tables: 1, byStatus: { 403: 1 } },
          webApiProbeAllRoles: { identity: 'all-roles', tables: 1, byStatus: { 200: 1 } },
        },
      },
    ],
    serve: {
      startMs: 100,
      stop: { graceful: true, ms: 10 },
      portals: [],
      checks: [{ name: 'distinct CSRF tokens', passed: false }],
    },
  };
  const problems = matrixProblems(matrix);
  assert.deepEqual(
    problems.map((item) => item.stage),
    ['liquid', 'import', 'sweep', 'serve'],
  );
  const markdown = formatMatrix(matrix);
  assert.match(markdown, /\| redirect \| 0\/2 ⚠ \|/);
  assert.match(markdown, /anonymous: status codes \| 500×1/);
  assert.match(markdown, /all-roles: status codes \| 200×1/);
  assert.match(markdown, /all-roles: identity \| contact, 2 role\(s\)/);
  assert.match(markdown, /Web API probe, all-roles session \| 1 tables: 200×1/);
  assert.match(markdown, /distinct CSRF tokens \| FAIL/);
  assert.match(markdown, /component:30 \(redirect\)/);
  assert.match(markdown, /liquid stage failed: boom/);
  const unsafe = formatMatrix({
    ...matrix,
    portals: matrix.portals.map((portal) => ({
      ...portal,
      import: { ...portal.import, website: { name: 'path\\|<img>[link](x)`' } },
    })),
  });
  // Markdown backslash escapes, readable in the terminal, not HTML entities.
  assert.ok(unsafe.includes(String.raw`path\\\|\<img\>\[link\](x)` + '\\`'), unsafe);
  assert.doesNotMatch(unsafe, /&#\d+;/);
});

/** Minimal unpacked solution: complete account and contact definitions, so the scaffold can create persona contacts. */
function solutionTree() {
  const attribute = (name, type, extra = '') =>
    `<attribute PhysicalName="${name}"><Type>${type}</Type><LogicalName>${name}</LogicalName>${extra}</attribute>`;
  const label = (text) => `<labels><label description="${text}" languagecode="1033" /></labels>`;
  const stateStatus =
    attribute(
      'statecode',
      'state',
      `<optionset><OptionSetType>state</OptionSetType><states><state value="0" defaultstatus="1" invariantname="Active">${label('Active')}</state><state value="1" defaultstatus="2" invariantname="Inactive">${label('Inactive')}</state></states></optionset>`,
    ) +
    attribute(
      'statuscode',
      'status',
      `<optionset><OptionSetType>status</OptionSetType><statuses><status value="1" state="0">${label('Active')}</status><status value="2" state="1">${label('Inactive')}</status></statuses></optionset>`,
    );
  const system = ['createdon', 'modifiedon', 'createdby', 'modifiedby', 'ownerid']
    .map((name) => attribute(name, name.endsWith('on') ? 'datetime' : 'lookup'))
    .join('');
  const entity = (name, set, attributes) =>
    `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><attributes>${attribute(`${name}id`, 'primarykey')}${attributes}${stateStatus}${system}</attributes><EntitySetName>${set}</EntitySetName></entity></EntityInfo></Entity>`;
  const name = (column) =>
    attribute(
      column,
      'nvarchar',
      '<DisplayMask>PrimaryName|ValidForForm</DisplayMask><RequiredLevel>none</RequiredLevel><MaxLength>100</MaxLength>',
    );
  return {
    'solutions/core/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>core</UniqueName></SolutionManifest></ImportExportXml>',
    'solutions/core/Other/Customizations.xml': `<ImportExportXml><Entities>${entity('account', 'accounts', name('name'))}${entity('contact', 'contacts', name('fullname') + attribute('firstname', 'nvarchar') + attribute('lastname', 'nvarchar') + attribute('parentcustomerid', 'customer'))}</Entities><EntityRelationships><EntityRelationship Name="contact_customer_accounts"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>contact</ReferencingEntityName><ReferencedEntityName>account</ReferencedEntityName><ReferencingAttributeName>parentcustomerid</ReferencingAttributeName></EntityRelationship></EntityRelationships></ImportExportXml>`,
  };
}

/** The two-portal project the matrix tests run: a standard and an enhanced export over one Solution. */
async function matrixProject(t) {
  const root = await tree(t, {
    ...Object.fromEntries(
      Object.entries(standardExport).map(([name, content]) => [`portals/standard/${name}`, content]),
    ),
    ...Object.fromEntries(
      Object.entries(enhancedExport).map(([name, content]) => [`portals/enhanced/${name}`, content]),
    ),
    ...solutionTree(),
    'mirage.project.yml': [
      'version: 2',
      'defaultPortal: std',
      'watch: false',
      'portals:',
      '  - { id: std, path: portals/standard, reference: dev }',
      '  - { id: enh, path: portals/enhanced }',
      'solutions:',
      '  - { id: core, path: solutions/core }',
      'references:',
      '  - { id: dev, origin: https://reference.example.test, environment: dev, default: true }',
      '',
    ].join('\n'),
  });
  return { project: path.join(root, 'mirage.project.yml'), out: path.join(root, 'matrix') };
}

const assertFiles = async (out, files) => {
  for (const file of files) assert.ok((await fs.stat(path.join(out, file))).isFile(), file);
};

/** Every portal stage of one portal. Each portal runs in a test of its own: the stages start a dozen runtimes. */
async function portalStages(t, id) {
  const { project, out } = await matrixProject(t);
  const matrix = await portalMatrix({ project, out, portals: [id], skip: ['serve'], log: () => {} });
  assert.deepEqual(
    matrix.portals.map((portal) => portal.id),
    [id],
  );
  assert.deepEqual(matrix.stages, ['import', 'bootstrap', 'liquid', 'webapi', 'sweep', 'scaffold', 'runtime']);
  assert.deepEqual(
    [matrix.personas, matrix.scaffoldPersonas, matrix.scaffoldProfile],
    [['anonymous'], ['anonymous', 'all-roles'], 'smoke'],
  );
  assert.equal(matrix.serve, undefined);
  const [portal] = matrix.portals;
  assert.deepEqual(portal.errors, [], `${portal.id}: ${JSON.stringify(portal.errors)}`);
  assert.equal(portal.origin, 'https://reference.example.test');
  assert.ok(portal.import.comparison.rows.length > 20);
  assert.equal(portal.bootstrap.layers, 1);
  assert.deepEqual(
    portal.sweep.runs.map((run) => run.persona),
    ['anonymous'],
  );
  assert.deepEqual(
    portal.scaffold.runs.map((run) => run.persona),
    ['scaffold anonymous', 'scaffold all-roles'],
  );
  assert.ok(portal.scaffold.personas >= 1, JSON.stringify(portal.scaffold));
  assert.deepEqual(portal.scaffold.coverage.roles, ['Authenticated Users']);
  assert.ok(portal.scaffold.startMs > 0);
  assert.ok(portal.runtime.coldStartMs > 0 && portal.runtime.warmStartMs > 0);
  assert.ok(portal.runtime.stateBytesAfterStart > 0);
  assert.equal(portal.runtime.admin, 200);
  assert.equal(portal.runtime.webApiProbe.tables, 1);
  assert.equal(portal.runtime.webApiProbeAllRoles, undefined);
  await assertFiles(out, ['matrix.json', 'matrix.md', `${id}/sweep.json`, `${id}/scaffold.json`, `${id}/runtime.json`]);
  assert.match(await fs.readFile(path.join(out, 'matrix.md'), 'utf8'), /## Scaffold data/);
  return { portal, out };
}

// Hang guard only: it drives a runtime, the CLI or child processes through this file's fixtures; on a loaded slow host that is slow, not hung.
test(
  'matrix runs every portal stage for the standard portal of a two-portal project',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { portal: standard, out } = await portalStages(t, 'std');
    assert.equal(standard.import.format, 'standard');
    // Contact read is granted to Authenticated Users only: anonymous 403, the signed-in coverage contact 200.
    assert.equal(standard.runtime.webApiProbe.results[0].status, 403);
    assert.equal(standard.scaffold.webApiProbe.results[0].status, 403);
    assert.equal(standard.scaffold.webApiProbeCoverage.results[0].status, 200);
    // The restricted page sends anonymous visitors to sign-in and renders for the signed-in coverage contact.
    const fresh = JSON.parse(await fs.readFile(path.join(out, 'std', 'sweep.json'), 'utf8')).runs;
    assert.equal(fresh[0].results.find((result) => result.url === '/work/').status, 302);
    const scaffolded = JSON.parse(await fs.readFile(path.join(out, 'std', 'scaffold.json'), 'utf8')).runs;
    const work = (persona) =>
      scaffolded.find((run) => run.persona === persona).results.find((result) => result.url === '/work/').status;
    assert.equal(work('scaffold anonymous'), 302);
    assert.equal(work('scaffold all-roles'), 200);
    assert.equal(standard.scaffold.runs[1].identity.authenticated, true);
  },
);

/** A catalogue site over the standard export whose startup preset (empty-local) has the given presetMode. */
async function presetSite(t, presetMode, files = standardExport) {
  const root = await tree(t, {
    ...Object.fromEntries(Object.entries(files).map(([name, content]) => [`portal/${name}`, content])),
    ...solutionTree(),
    'paqvilo.config.yml': [
      'sourceRoot: .',
      'defaultSite: site',
      'sites:',
      '  site:',
      '    source: portal',
      '    defaultEnv: local',
      '    environments: { local: http://127.0.0.1:8787 }',
      `    mirage: { solutionRoots: [./solutions/core], preset: empty-local, presetMode: ${presetMode} }`,
      '',
    ].join('\n'),
  });
  return { config: path.join(root, 'paqvilo.config.yml'), out: path.join(root, 'matrix') };
}

// @test-kind contract: the default scaffold personas must sign in on a site whose startup preset keeps an existing state
test('scaffold all-roles signs in the coverage contact on a site with a bootstrap startup preset', async (t) => {
  const { config, out } = await presetSite(t, 'bootstrap');
  const matrix = await portalMatrix({ config, sites: ['site'], out, only: ['scaffold'], log: () => {} });
  assert.deepEqual(matrix.problems, []);
  const [portal] = matrix.portals;
  assert.deepEqual(
    portal.scaffold.runs.map((run) => run.persona),
    ['scaffold anonymous', 'scaffold all-roles'],
  );
  assert.equal(portal.scaffold.runs[1].identity.authenticated, true);
  assert.deepEqual(portal.scaffold.runs[1].identity.roles, ['Authenticated Users']);
});

// @test-kind contract: the report names the link tables that the scaffold leaves empty, beside the tables without metadata
test('the scaffold stage names the link tables whose key no Solution states', async (t) => {
  const source = '{% fetchxml links %}<fetch><entity name="x_itemgroups"/></fetch>{% endfetchxml %}';
  const { config, out } = await presetSite(t, 'bootstrap', {
    ...standardExport,
    'web-templates/old/Old.webtemplate.source.html': source,
    'web-templates/old/Old.webtemplate.yml': 'adx_webtemplateid: old\nadx_name: Old',
  });
  const file = path.join(path.dirname(config), 'solutions/core/Other/Customizations.xml');
  const link =
    '<EntityRelationship Name="x_account_contact"><EntityRelationshipType>ManyToMany</EntityRelationshipType><FirstEntityName>account</FirstEntityName><SecondEntityName>contact</SecondEntityName><IntersectEntityName>x_itemgroups</IntersectEntityName></EntityRelationship>';
  const xml = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, xml.replace('<EntityRelationships>', `<EntityRelationships>${link}`));
  const matrix = await portalMatrix({ config, sites: ['site'], out, only: ['scaffold'], log: () => {} });
  assert.deepEqual(matrix.portals[0].scaffold.linkTablesWithoutKey, ['x_itemgroups']);
  const lines = (await fs.readFile(path.join(out, 'matrix.md'), 'utf8')).split('\n');
  const at = lines.findIndex((line) => line.startsWith('| referenced without metadata |'));
  assert.match(lines[at + 1], /^\| link tables without a stated key \| x\\?_itemgroups \|$/);
});

// @test-kind contract: the probe reads a column that Webapi/<table>/fields lists, as the key answers 403 when it is not listed
test('the Web API probe reads a table whose field list leaves out the primary key', async (t) => {
  const settings = standardExport['sitesetting.yml'].replace('contactid,fullname', 'parentcustomerid, fullname');
  assert.notEqual(settings, standardExport['sitesetting.yml']);
  const { config, out } = await presetSite(t, 'bootstrap', { ...standardExport, 'sitesetting.yml': settings });
  const matrix = await portalMatrix({ config, sites: ['site'], out, only: ['scaffold'], log: () => {} });
  const { webApiProbe, webApiProbeCoverage } = matrix.portals[0].scaffold;
  assert.equal(webApiProbe.results[0].status, 403);
  assert.deepEqual([webApiProbeCoverage.results[0].status, webApiProbeCoverage.results[0].rows], [200, 1]);
});

// @test-kind contract: a scaffold persona that cannot sign in names the persona, the reason and how to choose another
test('a scaffold persona whose contact a startup preset removes names the persona, the cause and the way out', async (t) => {
  const { config, out } = await presetSite(t, 'always');
  const matrix = await portalMatrix({ config, sites: ['site'], out, only: ['scaffold'], log: () => {} });
  const [problem] = matrix.problems;
  assert.equal(problem?.stage, 'scaffold', JSON.stringify(matrix.problems));
  assert.match(
    problem.problem,
    /^stage failed: scaffold persona 'all-roles' cannot sign in: coverage contact [0-9a-f-]{36} is not an active local contact/,
  );
  assert.match(problem.problem, /presetMode always replaces the scaffolded rows\)\./);
  assert.match(problem.problem, /Set the site's presetMode to bootstrap, or pass --scaffold-personas anonymous\.$/);
});

// @test-kind contract: render-sweep's configured persona names the contact that cannot sign in and the alternatives
test('render-sweep configured persona with an unknown contact names it and the personas to use instead', async (t) => {
  const { config } = await presetSite(t, 'bootstrap');
  const state = path.join(path.dirname(config), 'state.json');
  const contactId = '0f1a2b3c-0000-4000-8000-0000000000ff';
  await fs.writeFile(
    state,
    JSON.stringify({ simulator: { identity: { id: contactId, contactId, roleSource: 'memberships', roles: [] } } }),
  );
  await assert.rejects(
    renderSweep({ config, site: 'site', solutionRoots: [], persona: 'configured', state, limit: 1 }),
    (error) =>
      error.code === 'PERSONA_CONTACT_UNAVAILABLE' &&
      error.message ===
        `Persona 'configured' cannot sign in: the state's configured contact ${contactId} is not an active local ` +
          'contact. Select an active contact as the default persona in /_sim/ (Personas), or use --persona ' +
          'authenticated or all-roles.',
  );
});

test('matrix runs every portal stage for the enhanced portal of a two-portal project', async (t) => {
  const { portal: enhanced } = await portalStages(t, 'enh');
  assert.equal(enhanced.import.format, 'enhanced');
});

test('matrix serves a two-portal project after its source stages and checks multi-portal isolation', async (t) => {
  const { project, out } = await matrixProject(t);
  const matrix = await portalMatrix({ project, out, skip: ['sweep', 'scaffold', 'runtime'], log: () => {} });
  assert.deepEqual(
    matrix.portals.map((portal) => portal.id),
    ['std', 'enh'],
  );
  assert.deepEqual(matrix.stages, ['import', 'bootstrap', 'liquid', 'webapi', 'serve']);
  assert.deepEqual(matrix.personas, ['anonymous']);
  for (const portal of matrix.portals) {
    assert.deepEqual(portal.errors, [], `${portal.id}: ${JSON.stringify(portal.errors)}`);
    assert.equal(portal.origin, 'https://reference.example.test');
    assert.ok(portal.import.comparison.rows.length > 20);
    assert.equal(portal.bootstrap.layers, 1);
  }
  const [standard, enhanced] = matrix.portals;
  assert.equal(standard.import.format, 'standard');
  assert.equal(enhanced.import.format, 'enhanced');
  assert.deepEqual(standard.liquid.missingIncludes.map(({ name, classification }) => [name, classification]).sort(), [
    ['Absent Template', 'absent-from-export'],
    ['Old', 'inactive-in-export'],
  ]);
  assert.deepEqual(
    matrix.serve.checks.filter((item) => !item.passed),
    [],
  );
  assert.deepEqual(
    matrix.serve.portals.map((portal) => portal.projectPortal),
    ['std', 'enh'],
  );
  assert.ok(matrix.serve.stop.graceful);
  await assertFiles(out, ['matrix.json', 'matrix.md', 'std/import.json', 'enh/import.json']);
  const markdown = await fs.readFile(path.join(out, 'matrix.md'), 'utf8');
  assert.match(markdown, /## Multi-portal serve/);
  assert.match(markdown, /\| std \| enh \|/);
});

test('page components include Liquid-embedded forms and lists reached through static includes', () => {
  const portal = {
    templates: {
      layout: { id: 'layout', name: 'Layout', source: "{% include 'Body' %}" },
      Body: { id: 'body', name: 'Body', source: "{% entitylist name:'Cases' %}" },
    },
    pageTemplates: [{ id: 'pt', webTemplateId: 'layout' }],
    pages: [
      { id: 'a', pageTemplateId: 'pt', html: "{% webform name:'Apply' %}" },
      { id: 'b', formId: 'f1', html: '' },
    ],
  };
  assert.deepEqual([...pageComponentKinds(portal, portal.pages[0])].sort(), ['advancedform', 'list']);
  assert.deepEqual([...pageComponentKinds(portal, portal.pages[1])], ['basicform']);
  const summary = componentRequests(
    [
      { pageId: 'a', status: 200, derivedRecord: null, otherDiagnostics: ['COMPONENT_SCHEMA_REQUIRED'] },
      { pageId: 'b', status: 501, derivedRecord: { id: 'x' }, otherDiagnostics: [] },
    ],
    portal,
  );
  assert.deepEqual(summary.listPages, { requests: 1, byStatus: { 200: 1 } });
  assert.deepEqual(summary.basicFormPages, { requests: 1, byStatus: { 501: 1 } });
  assert.deepEqual(summary.recordRequests, { requests: 1, byStatus: { 501: 1 } });
  assert.deepEqual(summary.componentDiagnostics, { COMPONENT_SCHEMA_REQUIRED: 1 });
});

test("route collisions use the runtime's path normalization and separate distinct records from re-exported IDs", async () => {
  const { normalizePortalPath } = await import('../lib/importer.mjs');
  const { routeCollisions } = await import('../portal-matrix.mjs');
  const portal = {
    pages: [
      { id: 'home', name: 'Home', url: '/' },
      { id: 'news', name: 'News', url: '/news/' },
      { id: 'news', name: 'News (renamed copy)', url: '/news/' },
      { id: 'a', name: 'A', url: '/same/' },
      { id: 'b', name: 'B', url: '/Same/' },
    ],
    // A parentless web file whose partial URL starts with "/" is imported as "//file.json".
    webFiles: [{ id: 'file', name: 'file.json', url: '//file.json' }],
  };
  const { collisions, malformed } = routeCollisions(portal, normalizePortalPath);
  const byRoute = Object.fromEntries(collisions.map((item) => [item.route, item]));
  assert.equal(byRoute['/news'].distinctRecords, 1);
  assert.equal(byRoute['/same'].distinctRecords, 2);
  assert.deepEqual(
    malformed.map((item) => item.url),
    ['//file.json'],
  );
  // Whether "//file.json" still collides with "/" depends on normalizePortalPath; report either way.
  assert.equal(Boolean(byRoute['/']), normalizePortalPath('//file.json') === '/');
});

test('resolved duplicate copies and resolved URL claims are explained, not reported as problems', async (t) => {
  const dir = await tree(t, {
    ...standardExport,
    // The same page ID exported twice with different content (a stale renamed folder).
    'web-pages/work-old/Work-Old.webpage.yml':
      'adx_webpageid: work\nadx_name: Work (old)\nadx_isroot: true\nadx_parentpageid: home\nadx_partialurl: work\nadx_pagetemplateid: main',
  });
  const census = await exportCensus(dir);
  const portal = await importPortal(dir);
  const comparison = compareImport(census, portal);
  const page = comparison.rows.find((row) => row.kind === 'webpage');
  assert.equal(page.expected, 4);
  assert.equal(page.unexplained, 0, JSON.stringify(page));
  const { normalizePortalPath } = await import('../lib/importer.mjs');
  const { routeCollisions } = await import('../portal-matrix.mjs');
  const claimed = {
    pages: [
      { id: 'aaaaaaaa-0000-0000-0000-000000000001', name: 'First', url: '/same/' },
      { id: 'bbbbbbbb-0000-0000-0000-000000000002', name: 'Second', url: '/same/' },
    ],
    webFiles: [],
    diagnostics: [
      {
        code: 'URL_CLAIMED_TWICE',
        kind: 'webpage',
        path: '/same',
        usedId: 'aaaaaaaa-0000-0000-0000-000000000001',
        rule: 'id-order',
      },
    ],
  };
  const [collision] = routeCollisions(claimed, normalizePortalPath).collisions;
  assert.deepEqual(collision.resolved, { rule: 'id-order', served: 'First' });
  const problems = matrixProblems({
    portals: [
      {
        id: 'p',
        errors: [],
        import: { comparison: { unexplained: [] }, routes: { collisions: [collision], malformed: [] } },
      },
    ],
  });
  assert.deepEqual(problems, []);
});

// @test-kind contract: a --strict run that checked no page must not report success
test('--strict fails when a sweep selected no page in any portal, and every run says so', async (t) => {
  const { project, out } = await matrixProject(t);
  const run = async (...args) => {
    const child = spawn(
      process.execPath,
      [
        path.join(import.meta.dirname, '..', 'portal-matrix.mjs'),
        ...['--project', project, '--portal', 'std', '--only', 'sweep', '--out', out, ...args],
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    const stderr = text(child.stderr);
    const [code] = await once(child, 'close');
    return { code, stderr: await stderr };
  };
  const strict = await run('--path', '/nowhere/', '--strict');
  assert.equal(strict.code, 2, strict.stderr);
  assert.match(strict.stderr, /portal-matrix --strict selected no page in sweep: check --path, --limit/);
  assert.match(await fs.readFile(path.join(out, 'matrix.md'), 'utf8'), /sweep: no page was selected/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(out, 'matrix.json'), 'utf8')).stagesWithoutPages, ['sweep']);
  const lenient = await run('--path', '/nowhere/');
  assert.equal(lenient.code, 0, lenient.stderr);
  assert.match(lenient.stderr, /portal-matrix selected no page in sweep/);
  const found = await run('--path', '/work', '--strict');
  assert.equal(found.code, 0, found.stderr);
  assert.doesNotMatch(found.stderr, /selected no page/);
});

// @test-kind contract: an assignment to a portal that does not exist must be refused, not ignored
test('a preset or an environment for an unknown portal is refused before any stage runs', async (t) => {
  const { project, out } = await matrixProject(t);
  const stages = [];
  const matrix = (options) => portalMatrix({ out, only: ['import'], log: (line) => stages.push(line), ...options });
  await assert.rejects(matrix({ project, presets: { stdd: 'empty-local' } }), {
    message: `Portal 'stdd' is not configured in ${project}. Close matches: std. Available portals: std, enh.`,
  });
  await assert.rejects(matrix({ project, env: { std: 'test' } }), /--env selects the environment of a catalogue site/);
  const site = await presetSite(t, 'bootstrap');
  await assert.rejects(matrix({ config: site.config, sites: ['site'], presets: { sitee: 'empty-local' } }), {
    message: "--preset names the unknown site 'sitee'. Close matches: site. Available sites: site.",
  });
  await assert.rejects(matrix({ config: site.config, sites: ['site'], env: { nosuch: 'local' } }), {
    message: "--env names the unknown site 'nosuch'. Available sites: site.",
  });
  assert.deepEqual(stages, []);
  // A preset of a portal that this run leaves out is not a mistake: one command line can serve every selection.
  const other = await matrix({ project, portals: ['std'], presets: { enh: 'empty-local' } });
  assert.deepEqual(other.problems, []);
});

// @test-kind contract: a JSON response that does not parse is a matrix problem, as an injected non-document is
test('the matrix reports a JSON response that does not parse as a problem of the sweep', async (t) => {
  const dir = await tree(t, {
    'portal/website.yml': 'adx_websiteid: site\nadx_name: Feed',
    'portal/web-pages/home/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: json',
    'portal/page-templates/Json.pagetemplate.yml':
      'adx_pagetemplateid: json\nadx_name: Json\nadx_usewebsiteheaderandfooter: false\nadx_webtemplateid: feed',
    'portal/web-templates/Feed.webtemplate.yml':
      'adx_webtemplateid: feed\nadx_name: Feed\nadx_mimetype: application/json',
    'portal/web-templates/Feed.webtemplate.source.html': '{ "name": "a"b" }',
    'project.yml': 'version: 2\nportals:\n  - id: feed\n    path: ./portal\n',
  });
  const matrix = await portalMatrix({
    project: path.join(dir, 'project.yml'),
    out: path.join(dir, 'out'),
    only: ['sweep'],
    log: () => {},
  });
  assert.deepEqual(
    matrix.problems.map((item) => [item.stage, item.problem.replace(/: (Expected|Unexpected).*$/, '')]),
    matrix.portals[0].sweep.runs.map((run) => ['sweep', `${run.persona}: / sends JSON that does not parse`]),
  );
});
