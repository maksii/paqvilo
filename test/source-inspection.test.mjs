// @test-kind unproven: the checks in this file exercise source inspection with local fixtures; no native capture establishes the behaviour they assert.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
  createApiRouteObserver,
  createSourceInspector,
  inspectionSources,
  inspectRenderedPage,
} from '../lense/source-inspection.mjs';
import { inspectionFixture, addNativeInspectionFixture } from './source-inspection-fixture.mjs';
import { resolveDeploymentProfiles } from '../mirage/lib/deployment-profiles.mjs';
import { settleFileTimes } from '../mirage/test/support/file-times.mjs';
import { assemblyXml, stepXml, pluginId } from '../mirage/test/plugin-fixture.mjs';

// @test-kind contract: the serialized browser collector retains its public function identity
test('the serialized browser collector retains its public function identity', () => {
  assert.equal(inspectRenderedPage.name, 'inspectRenderedPage');
  assert.equal(inspectRenderedPage.length, 0);
  const embedded = vm.runInNewContext('(' + inspectRenderedPage.toString() + ')');
  assert.equal(embedded.name, 'inspectRenderedPage');
  assert.equal(embedded.length, 0);
});

// @test-kind contract: the route observer keeps the Web API routes the session itself saw, independent of the page's resource buffer
test('the route observer records entity sets and server logic routes from request URLs and resets', () => {
  const observer = createApiRouteObserver();
  const document = 'https://portal.invalid/p';
  observer.record('https://portal.invalid/_api/x_things(1)', document);
  observer.record('https://portal.invalid/_api/serverlogics/x_logic?x=1', document);
  observer.record('https://portal.invalid/other', document);
  observer.record('not a url', document);
  const rendered = { assets: [], controls: [], apiSets: ['x_fromPage'] };
  const merged = observer.merge(rendered);
  // requestPaths (C27): every same-origin request path, pathname only, so web files, server logic and cloud-flow
  // endpoints the session requested are marked; the query value of the first request is not kept.
  assert.deepEqual(merged, {
    assets: [],
    controls: [],
    apiSets: ['x_fromPage', 'x_things', 'serverlogics'],
    serverLogicPaths: ['/_api/serverlogics/x_logic'],
    requestPaths: ['/_api/x_things(1)', '/_api/serverlogics/x_logic', '/other'],
  });
  assert.deepEqual(rendered, { assets: [], controls: [], apiSets: ['x_fromPage'] });
  observer.navigationRequested(document);
  observer.committed(document);
  const afterReset = observer.merge({ assets: [], controls: [] });
  assert.deepEqual(afterReset, { assets: [], controls: [], apiSets: [] });
  assert.equal('serverLogicPaths' in afterReset, false);
});

// @test-kind contract: only the navigation the main frame requested and committed clears the routes of the document it replaces
test('the route observer keeps routes through same-document navigations, downloads and empty responses', () => {
  const observer = createApiRouteObserver();
  observer.record('https://portal.invalid/_api/x_a', 'https://portal.invalid/p');
  const apiSets = () => observer.merge({ assets: [], controls: [] }).apiSets;
  observer.committed('https://portal.invalid/p?page=2');
  assert.deepEqual(apiSets(), ['x_a'], 'a commit without a requested navigation keeps the routes');
  observer.navigationRequested('https://portal.invalid/dl');
  observer.committed('https://portal.invalid/p#x');
  assert.deepEqual(apiSets(), ['x_a'], 'a navigation that never commits keeps the routes');
  observer.navigationRequested('https://portal.invalid/next');
  observer.committed('https://portal.invalid/next#top');
  assert.deepEqual(apiSets(), [], 'the committed navigation clears the routes, ignoring the fragment');
});

// @test-kind contract: a request to another origin is never evidence for the page that the observer watches
test('the route observer ignores requests to another origin than the document', () => {
  const observer = createApiRouteObserver();
  observer.record('https://other.invalid/_api/x_b', 'https://portal.invalid/p');
  observer.record('https://other.invalid/_api/serverlogics/x_c', 'https://portal.invalid/p');
  assert.deepEqual(observer.merge({ assets: [], controls: [] }), { assets: [], controls: [], apiSets: [] });
});

// @test-kind contract: a server logic route called after the page's resource buffer filled is attributed as an observed request
test('a server logic called after the resource buffer filled is still reported as an observed request', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  const dir = path.join(fx.portal, 'server-logic');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'orders.serverlogic.yml'), 'adx_serverlogicid: orders-logic\nadx_name: orders');
  fs.writeFileSync(path.join(dir, 'orders.js'), 'function get() {}');
  fs.writeFileSync(
    path.join(fx.portal, 'web-pages/home/Home.webpage.copy.html'),
    '<p>No script references the operation.</p>',
  );
  const observer = createApiRouteObserver();
  observer.record('https://portal.invalid/_api/serverlogics/orders?$top=1', 'https://portal.invalid/');
  const rendered = observer.merge({ assets: [], controls: [] });
  const { report } = await createSourceInspector({ sourceDir: fx.portal }).inspect('/', rendered);
  const rows = report.logic
    .filter((row) => row.kind === 'server-logic')
    .map((row) => ({ name: row.name, evidence: row.evidence }));
  assert.deepEqual(rows, [{ name: 'orders', evidence: 'observed-request' }]);
});

test('list action modal forms and Web API column candidates come from the selected exports', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  fs.mkdirSync(path.join(fx.portal, 'lists'));
  const settings = {
    ViewActions: [{ Type: 'CrmEntityFormView-CreateAction', EntityFormId: 'widget-edit', TargetType: 0 }],
    ItemActions: [{ Type: 'CrmEntityFormView-EditAction', EntityFormId: 'widget-edit', TargetType: 0 }],
  };
  fs.writeFileSync(
    path.join(fx.portal, 'lists/Items.list.yml'),
    `adx_entitylistid: item-list\nadx_name: Items\nadx_entityname: fx_widget\nadx_settings: ${JSON.stringify(JSON.stringify(settings))}`,
  );
  fs.writeFileSync(
    path.join(fx.portal, 'web-pages/home/Home.webpage.copy.html'),
    '{% entitylist name: "Items" %}{% endentitylist %}<script src="/widget.js"></script>',
  );
  fs.writeFileSync(
    path.join(fx.portal, 'web-pages/home/Home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Widgets\nadx_partialurl: /\nadx_pagetemplateid: main',
  );
  fs.writeFileSync(path.join(fx.portal, 'web-files/widget.js'), 'fetch("/_api/fx_widgets");');
  const { report } = await createSourceInspector({
    sourceDir: fx.portal,
    mirageConfig: { solutionRoots: [fx.solution] },
  }).inspect('/');
  const form = report.forms.find((row) => row.id === 'widget-edit');
  assert.ok(form);
  assert.equal(form.evidence, 'configured-list-modal-form');
  assert.equal(form.usedBy.length, 2);
  assert.ok(report.apiReferences.some((row) => row.entity === 'fx_widget'));
  assert.ok(report.columns.some((row) => row.entity === 'fx_widget' && row.name === 'fx_title'));
});

// @test-kind contract: element candidates preserve page, template, snippet and script source identity without runtime ownership claims
test('element candidates preserve page, template, snippet and script source identity without runtime ownership claims', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  fs.appendFileSync(
    path.join(fx.portal, 'web-pages/home/Home.webpage.copy.html'),
    '<div id="page-block"><button id="fx_title">Title</button></div>',
  );
  fs.appendFileSync(
    path.join(fx.portal, 'web-templates/Partial.webtemplate.source.html'),
    '<aside id="template-block"></aside>',
  );
  fs.writeFileSync(
    path.join(fx.portal, 'content-snippets/Banner.contentsnippet.value.html'),
    '<span id="snippet-block">A source fixture</span>',
  );
  fs.writeFileSync(path.join(fx.portal, 'web-files/widget.js'), 'document.getElementById("fx_title");');
  const { report } = await createSourceInspector({ sourceDir: fx.portal }).inspect('/');
  for (const [selector, suffix] of [
    ['#page-block', 'Home.webpage.copy.html'],
    ['#template-block', 'Partial.webtemplate.source.html'],
    ['#snippet-block', 'Banner.contentsnippet.value.html'],
  ]) {
    const row = report.elementSources.find((item) => item.selector === selector);
    assert.ok(row?.sourceFile.endsWith(suffix), `${selector} resolves to its owning exported source`);
    assert.equal(row.certainty, 'candidate');
    assert.equal(row.evidence, 'source-selector');
  }
  const script = report.elementSources.find((item) => item.selector === '#fx_title' && item.kind === 'script');
  assert.ok(script.sourceFile.endsWith('widget.js'));
  assert.equal(script.line, 1);
  assert.equal(script.certainty, 'candidate');
});

test('platform routes index the website shell includes while authored bare-shell pages respect their template', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  fs.appendFileSync(
    path.join(fx.portal, 'website.yml'),
    '\nadx_headerwebtemplateid: header\nadx_footerwebtemplateid: footer',
  );
  for (const [name, id, body] of [
    ['Header', 'header', '<header id="site-header">{% include "Logo" %}</header>'],
    ['Logo', 'logo', '<img id="site-logo" src="/logo.svg">'],
    ['Footer', 'footer', '<footer id="site-footer"></footer>'],
  ]) {
    fs.writeFileSync(
      path.join(fx.portal, `web-templates/${name}.webtemplate.yml`),
      `adx_webtemplateid: ${id}\nadx_name: ${name}`,
    );
    fs.writeFileSync(path.join(fx.portal, `web-templates/${name}.webtemplate.source.html`), body);
  }
  const inspector = createSourceInspector({ sourceDir: fx.portal });
  const platform = (await inspector.inspect('/SignIn')).report;
  assert.equal(platform.page, null);
  assert.ok(platform.elementSources.some((row) => row.selector === '#site-logo'));
  assert.ok(platform.webTemplates.some((row) => row.name === 'Footer'));
  const authored = (await inspector.inspect('/')).report;
  assert.equal(
    authored.webTemplates.some((row) => row.name === 'Header'),
    false,
    'exported usewebsiteheaderandfooter=false excludes the shell',
  );
});

// @test-kind contract: source inspection retains markup from the 900th of a thousand referenced snippets and declares oversized bodies
test('source inspection retains markup from the 900th of a thousand referenced snippets and declares oversized bodies', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  const snippets = Array.from({ length: 1000 }, (_, index) => ({
    adx_contentsnippetid: 'late-' + index,
    adx_name: 'Late ' + index,
    adx_value: `<aside id="late-${index}"></aside>`,
  }));
  snippets.push({ adx_contentsnippetid: 'oversized', adx_name: 'Oversized', adx_value: 'x'.repeat(1024 * 1024 + 1) });
  fs.writeFileSync(path.join(fx.portal, 'contentsnippet.yml'), JSON.stringify(snippets));
  fs.appendFileSync(
    path.join(fx.portal, 'web-pages/home/Home.webpage.copy.html'),
    snippets.map((row) => `{{ snippets[${JSON.stringify(row.adx_name)}] }}`).join(''),
  );
  const { report } = await createSourceInspector({ sourceDir: fx.portal }).inspect('/');
  assert.ok(report.elementSources.some((row) => row.selector === '#late-900'));
  assert.equal(report.snippets.filter((row) => row.name.startsWith('Late ')).length, 1000);
  assert.equal(report.elementSourceLimits.truncated, true);
});

test('a rendered classic list adds its configured view and columns even without a static page reference', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  const id = '10000000-0000-4000-8000-000000000001';
  fs.mkdirSync(path.join(fx.portal, 'lists'));
  fs.writeFileSync(
    path.join(fx.portal, 'lists/Items.list.yml'),
    `adx_entitylistid: ${id}\nadx_name: Items\nadx_entityname: fx_widget\nadx_view: item-view`,
  );
  fs.mkdirSync(path.join(fx.solution, 'Entities/fx_widget/SavedQueries'), { recursive: true });
  fs.writeFileSync(
    path.join(fx.solution, 'Entities/fx_widget/SavedQueries/Items.xml'),
    '<savedquery><savedqueryid>item-view</savedqueryid><fetchxml><fetch><entity name="fx_widget"><attribute name="fx_title"/></entity></fetch></fetchxml><layoutxml><grid><row><cell name="fx_title"/></row></grid></layoutxml><LocalizedNames><LocalizedName description="Items" languagecode="1033"/></LocalizedNames></savedquery>',
  );
  const { report } = await createSourceInspector({
    sourceDir: fx.portal,
    mirageConfig: { project: fx.project },
  }).inspect('/', { controls: [{ listId: id.replaceAll('-', '') }] });
  assert.deepEqual(report.components.find((row) => row.kind === 'list').viewIds, ['item-view']);
  assert.ok(report.views.some((row) => row.id === 'item-view'));
  assert.ok(report.columns.some((row) => row.entity === 'fx_widget' && row.name === 'fx_title'));
});

// @test-kind contract: repeated enrichment keeps unresolved diagnostics stable and rejects absent reports clearly
test('repeated enrichment keeps unresolved diagnostics stable and rejects absent reports clearly', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  fs.appendFileSync(
    path.join(fx.portal, 'web-pages/home/Home.webpage.copy.html'),
    '{% codecomponent name: unknown.Control %}',
  );
  const inspector = createSourceInspector({ sourceDir: fx.portal }),
    { report } = await inspector.inspect('/');
  await inspector.enrich(report);
  const before = structuredClone(report.unresolved);
  await inspector.enrich(report);
  assert.deepEqual(report.unresolved, before);
  assert.ok(before.some((row) => row.kind === 'code-component'));
  for (const value of [null, undefined, [], 42, 'report'])
    await assert.rejects(() => inspector.enrich(value), /requires a page report object/);
});

test('inspection traces exported plugin steps applicable to page tables with type and assembly sources, without claiming live execution', async (t) => {
  // The reuse assertions below concern files written moments ago.
  settleFileTimes(t);
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  const assembly = path.join(fx.solution, 'PluginAssemblies/Synthetic/Synthetic.xml');
  const steps = path.join(fx.solution, 'SdkMessageProcessingSteps');
  fs.mkdirSync(path.dirname(assembly), { recursive: true });
  fs.mkdirSync(steps, { recursive: true });
  fs.writeFileSync(assembly, assemblyXml);
  fs.writeFileSync(path.join(steps, 'update.xml'), stepXml(7, { message: 'Update', attributes: 'fx_title' }));
  fs.writeFileSync(path.join(steps, 'unrelated.xml'), stepXml(8, { entity: 'fx_other' }));
  const code = path.join(fx.work, 'components/Plugins/Rules.cs');
  fs.mkdirSync(path.dirname(code), { recursive: true });
  fs.writeFileSync(code, 'namespace Invented.WidgetRules { class Validate {} }');
  const projectData = JSON.parse(
    JSON.stringify({
      version: 2,
      portals: [
        {
          id: 'fixture',
          path: './portal',
          observed: {
            evidence: 'Invented source mapping',
            pluginSources: {
              'Invented.WidgetRules.Validate': {
                path: 'components/Plugins/Rules.cs',
                evidence: 'Exact source fixture',
              },
            },
          },
        },
      ],
      solutions: [{ id: 'sample', path: './solution' }],
    }),
  );
  const projectFile = path.join(fx.work, 'project.json');
  fs.writeFileSync(projectFile, JSON.stringify(projectData));
  const inspector = createSourceInspector({ sourceDir: fx.portal, mirageConfig: { project: projectFile } });
  const { report, roots } = await inspector.inspect('/');
  const plugin = report.logic.find((item) => item.kind === 'plugin-step');
  assert.equal(plugin.id, pluginId(7));
  assert.equal(plugin.evidence, 'exported-table-registration');
  assert.equal(plugin.effective, 'unknown');
  assert.equal(report.logic.filter((item) => item.kind === 'plugin-step').length, 1);
  assert.equal(plugin.sources[0].sourceFile, assembly);
  assert.equal(plugin.sources[1].sourceFile, assembly);
  assert.equal(plugin.sources[2].kind, 'plugin-code');
  assert.equal(plugin.sources[2].sourceFile, code);
  assert.ok(roots.includes(path.dirname(code)));
  assert.equal(roots.includes(fx.work), false, 'broad project root is not exposed');
  assert.match(plugin.description, /input attributes: fx_title.*live execution unknown/);
  assert.deepEqual(report.pluginInventory, { assemblies: 1, types: 1, steps: 2, applicable: 1, effective: 'unknown' });
  const initialReloads = inspector.stats().reloads;
  fs.unlinkSync(code);
  inspector.invalidate();
  const removed = await inspector.inspect('/');
  assert.equal(
    removed.report.logic.some((item) => item.sources?.some((source) => source.kind === 'plugin-code')),
    false,
    'deleted mapped source cannot remain current evidence',
  );
  assert.equal(removed.roots.includes(path.dirname(code)), false);
  assert.equal(inspector.stats().reloads, initialReloads + 1);
  fs.writeFileSync(code, 'namespace Invented.WidgetRules { class Validate {} }');
  inspector.invalidate();
  assert.ok(
    (await inspector.inspect('/')).report.logic.some((item) =>
      item.sources?.some((source) => source.kind === 'plugin-code'),
    ),
    'recreated mapped source is discovered',
  );
  assert.equal(inspector.stats().reloads, initialReloads + 2);
  fs.appendFileSync(code, '\n// Invented source edit');
  inspector.invalidate();
  await inspector.inspect('/');
  assert.equal(inspector.stats().reloads, initialReloads + 3, 'a mapped file edit invalidates source evidence');
  fs.writeFileSync(path.join(path.dirname(code), 'Unrelated.cs'), '// Not mapped');
  inspector.invalidate();
  await inspector.inspect('/');
  assert.equal(
    inspector.stats().reloads,
    initialReloads + 3,
    'unrelated trusted-root files do not trigger a broad scan or reload',
  );
  const invalid = createSourceInspector({
    sourceDir: fx.portal,
    mirageConfig: {
      solutionRoots: [fx.solution],
      observed: {
        pluginSources: {
          'Invented.WidgetRules.Validate': {
            root: fx.work,
            path: '../outside.cs',
            evidence: 'Invented invalid mapping',
          },
        },
      },
    },
  });
  assert.equal(
    (await invalid.inspect('/')).report.logic.some((item) =>
      item.sources?.some((source) => source.kind === 'plugin-code'),
    ),
    false,
    'invalid mappings stay unavailable instead of failing the fingerprint',
  );
});

test('live inspection selects exported route languages and matching snippet source identity', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  fs.appendFileSync(path.join(fx.portal, 'website.yml'), '\nadx_defaultlanguage: lang-en');
  fs.writeFileSync(
    path.join(fx.portal, 'websitelanguage.yml'),
    '- adx_websitelanguageid: lang-en\n  adx_name: English\n  adx_languagecode: en-US\n  adx_lcid: 1033\n- adx_websitelanguageid: lang-fr\n  adx_name: French\n  adx_languagecode: fr-FR\n  adx_lcid: 1036',
  );
  for (const [code, language, label] of [
    ['en-US', 'lang-en', 'English'],
    ['fr-FR', 'lang-fr', 'French'],
  ]) {
    const prefix = path.join(fx.portal, `web-pages/home/Home.${code}.webpage`);
    fs.writeFileSync(
      `${prefix}.yml`,
      `adx_webpageid: home-${code}\nadx_rootwebpageid: home\nadx_isroot: false\nadx_name: ${label} page\nadx_webpagelanguageid: ${language}\nadx_partialurl: /\nadx_pagetemplateid: main`,
    );
    fs.writeFileSync(`${prefix}.copy.html`, `{{ snippets["Banner"] }}<p>${label}</p>`);
    fs.writeFileSync(`${prefix}.custom_javascript.js`, `window.language = '${code}';`);
    const snippet = path.join(fx.portal, `content-snippets/Banner.${code}.contentsnippet`);
    fs.writeFileSync(
      `${snippet}.yml`,
      `adx_contentsnippetid: banner-${code}\nadx_name: Banner\nadx_contentsnippetlanguageid: ${language}`,
    );
    fs.writeFileSync(`${snippet}.value.html`, `${label} banner`);
  }
  fs.writeFileSync(
    path.join(fx.portal, 'content-snippets/ZZDisabled.contentsnippet.yml'),
    'adx_contentsnippetid: disabled-banner\nadx_name: Banner\nadx_contentsnippetlanguageid: lang-fr\nadx_statecode: 1\nadx_value: Inactive banner',
  );
  const inspector = createSourceInspector({ sourceDir: fx.portal, mirageConfig: { project: fx.project } });
  const french = (await inspector.inspect('/fr-FR/')).report;
  assert.equal(french.language.code, 'fr-FR');
  assert.equal(french.page.title, 'French page');
  assert.equal(french.requestPath, '/fr-FR/');
  assert.equal(
    french.pageSources.find((row) => row.name === 'Language page JavaScript').sourceFile,
    path.join(fx.portal, 'web-pages/home/Home.fr-FR.webpage.custom_javascript.js'),
  );
  assert.equal(french.snippets[0].value, 'French banner');
  assert.equal(
    french.snippets[0].sourceFile,
    path.join(fx.portal, 'content-snippets/Banner.fr-FR.contentsnippet.value.html'),
  );
  const english = (await inspector.inspect('/en-US/')).report;
  assert.equal(english.page.title, 'English page');
  assert.equal(english.snippets[0].value, 'English banner');
  assert.equal(
    english.snippets[0].sourceFile,
    path.join(fx.portal, 'content-snippets/Banner.en-US.contentsnippet.value.html'),
  );
  assert.equal((await inspector.inspect('/zz-ZZ/')).report.page, null);
});

// @test-kind contract: asset inspection follows relative declared references with exact browser path matching
test('asset inspection follows relative declared references with exact browser path matching', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  fs.writeFileSync(
    path.join(fx.portal, 'web-pages/home/Home.webpage.copy.html'),
    '<script src="widget.js?v=1"></script><link href="assets/theme.css"><script src="/unrelated.js.backup"></script><img src="https://external.invalid/foreign.svg">',
  );
  const files = {
    'assets/theme.css': '@import "./nested.css"; .icon { background: url("../logo.svg#icon"); }',
    'assets/nested.css': '@font-face { src: url("../font.woff2"); }',
    'module.js': "export const table = '/_api/fx_widgets';",
    'logo.svg': '<svg/>',
    'font.woff2': 'fixture',
    'unrelated.js': 'window.unrelated = true;',
    'foreign.svg': '<svg/>',
  };
  fs.writeFileSync(path.join(fx.portal, 'web-files/widget.js'), "import('./module.js');");
  for (const [route, body] of Object.entries(files)) {
    const name = route.replaceAll('/', '-');
    fs.writeFileSync(
      path.join(fx.portal, `web-files/${name}.webfile.yml`),
      `adx_webfileid: ${name}\nadx_name: ${name}\nadx_partialurl: ${route}\nadx_parentpageid: home\nfilename: ${name}`,
    );
    fs.writeFileSync(path.join(fx.portal, `web-files/${name}`), body);
  }
  const { report } = await createSourceInspector({
    sourceDir: fx.portal,
    mirageConfig: { project: fx.project },
  }).inspect('/');
  assert.deepEqual(report.assets.map((row) => row.url).sort(), [
    '/assets/nested.css',
    '/assets/theme.css',
    '/font.woff2',
    '/logo.svg',
    '/module.js',
    '/widget.js',
  ]);
  assert.equal(report.apiReferences.find((row) => row.name === 'fx_widgets')?.entity, 'fx_widget');
});

test('PCF schema-name references trace literal dataset tables, views and columns while dynamic or ambiguous bindings stay unknown', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  addNativeInspectionFixture(fx);
  fs.writeFileSync(
    path.join(fx.portal, 'web-pages/home/Home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Widget page\nadx_partialurl: /\nadx_pagetemplateid: main',
  );
  fs.writeFileSync(
    path.join(fx.portal, 'web-pages/home/Home.webpage.copy.html'),
    `{% codecomponent name:fx_Example.Grid, Rows:'child-view' %}{% codecomponent name:fx_Example.Grid, Rows:page.view %}{% codecomponent name:fx_example.grid, Rows:'fx_child' %}{% codecomponent name:fx_Example.Grid, Rows:'Related children' %}`,
  );
  const controlDir = path.join(fx.solution, 'Controls/fx_Example.Grid');
  fs.mkdirSync(controlDir, { recursive: true });
  fs.writeFileSync(
    path.join(controlDir, 'ControlManifest.xml'),
    '<manifest><control namespace="Example" constructor="Grid" control-type="standard"><data-set name="Rows"/><resources><code path="bundle.js" order="1"/></resources></control></manifest>',
  );
  fs.writeFileSync(
    path.join(controlDir, 'ControlManifest.xml.data.xml'),
    '<CustomControl><Name>fx_Example.Grid</Name></CustomControl>',
  );
  fs.writeFileSync(path.join(controlDir, 'bundle.js'), 'window.Example = {};');
  const viewFile = path.join(fx.solution, 'Entities/fx_child/SavedQueries/child-view.xml');
  fs.writeFileSync(
    path.join(fx.solution, 'Entities/fx_child/SavedQueries/duplicate-view.xml'),
    fs.readFileSync(viewFile, 'utf8').replace('child-view', 'duplicate-view'),
  );
  const { report } = await createSourceInspector({
    sourceDir: fx.portal,
    mirageConfig: { project: fx.project },
  }).inspect('/');
  const [view, dynamic, table, ambiguous] = report.codeComponents;
  assert.equal(view.binding, 'declared-schema-name');
  assert.equal(view.sourceFile, path.join(controlDir, 'ControlManifest.xml'));
  assert.equal(view.datasets[0].sourceFile, viewFile);
  assert.equal(view.datasets[0].entity, 'fx_child');
  assert.equal(view.datasets[0].viewId, 'child-view');
  assert.equal(view.datasets[0].fields[0].name, 'fx_name');
  assert.equal(dynamic.datasets[0].resolved, false);
  assert.equal(dynamic.datasets[0].evidence, 'dynamic-reference');
  assert.equal(table.schemaName, 'fx_Example.Grid');
  assert.equal(table.datasets[0].sourceFile, path.join(fx.solution, 'Entities/fx_child/Entity.xml'));
  assert.equal(ambiguous.datasets[0].resolved, false);
  assert.equal(report.views.find((row) => row.id === 'child-view').evidence, 'code-component-dataset');
  assert.equal(
    report.columns.find((row) => row.entity === 'fx_child' && row.name === 'fx_name').evidence,
    'code-component-dataset',
  );
  assert.equal(report.tables.find((row) => row.logicalName === 'fx_child').permissions.effective, 'unknown');
  assert.equal(
    report.unresolved.some((row) => /Multiple exported views/.test(row.reason)),
    true,
  );
});

test('native PCF inspection links FormXml, enabled attribute metadata and manifests without treating model-driven defaults as portal enablement', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  const formFile = path.join(fx.solution, 'Entities/fx_widget/FormXml/main/widget-form.xml');
  const descriptions =
    '<controlDescriptions><controlDescription forControl="native-editor"><customControl name="fx_Example.Editor" formFactor="0"><parameters><value>fx_title</value><caption static="true" type="SingleLine.Text">Configured label</caption></parameters></customControl><customControl name="fx_Example.Tablet" formFactor="1"><parameters><value>fx_title</value></parameters></customControl></controlDescription></controlDescriptions>';
  fs.writeFileSync(
    formFile,
    fs
      .readFileSync(formFile, 'utf8')
      .replace('id="fx_title"', 'id="fx_title" uniqueid="native-editor"')
      .replace('</tabs>', `</tabs>${descriptions}`),
  );
  const metadataFile = path.join(fx.portal, 'basic-forms/Widget.basicform.basicformmetadata.yml');
  fs.writeFileSync(
    metadataFile,
    'adx_entityformmetadataid: editor-setting\nadx_entityform: widget-edit\nadx_type: 100000000\nadx_attributelogicalname: fx_title\nadx_controlstyle: 756150001',
  );
  for (const component of ['Editor', 'Tablet']) {
    const controlDir = path.join(fx.solution, `Controls/fx_Example.${component}`);
    fs.mkdirSync(controlDir, { recursive: true });
    fs.writeFileSync(
      path.join(controlDir, 'ControlManifest.xml'),
      `<manifest><control namespace="Example" constructor="${component}" control-type="standard"><property name="value" of-type="SingleLine.Text" usage="bound"/><resources><code path="bundle.js" order="1"/></resources></control></manifest>`,
    );
    fs.writeFileSync(
      path.join(controlDir, 'ControlManifest.xml.data.xml'),
      `<CustomControl><Name>fx_Example.${component}</Name></CustomControl>`,
    );
    fs.writeFileSync(path.join(controlDir, 'bundle.js'), 'window.Example = {};');
  }
  const inspector = createSourceInspector({ sourceDir: fx.portal, mirageConfig: { project: fx.project } });
  const rendered = { controls: [{ schemaName: 'fx_Example.Editor', nativeField: 'fx_title' }] };
  let { report } = await inspector.inspect('/', rendered);
  const editor = report.codeComponents.find((row) => row.name === 'fx_Example.Editor');
  const tablet = report.codeComponents.find((row) => row.name === 'fx_Example.Tablet');
  assert.equal(editor.binding, 'native-formxml');
  assert.equal(editor.sourceFile, path.join(fx.solution, 'Controls/fx_Example.Editor/ControlManifest.xml'));
  assert.equal(editor.formSource.sourceFile, formFile);
  assert.equal(editor.metadataSources[0].sourceFile, metadataFile);
  assert.equal(editor.enablement, 'configured');
  assert.equal(editor.selectedDesktop, true);
  assert.equal(editor.evidence, 'rendered-and-form-source');
  assert.equal(editor.parameters.value.column, 'fx_title');
  assert.equal(tablet.selectedDesktop, false);
  fs.writeFileSync(metadataFile, fs.readFileSync(metadataFile, 'utf8').replace('756150001', '0'));
  inspector.invalidate();
  report = (await inspector.inspect('/')).report;
  assert.equal(report.codeComponents.find((row) => row.name === 'fx_Example.Editor').enablement, 'not-enabled');
});

test('portal-only live inspection resolves source chains, files and role grants without claiming effective access', async (t) => {
  const fx = inspectionFixture({ ownRepository: true });
  t.after(fx.cleanup);
  const inspector = createSourceInspector({ sourceDir: fx.portal });
  const { report, roots } = await inspector.inspect('/', {
    assets: [{ path: '/widget.css' }],
    controls: [{ tag: 'input', id: 'fx_title', name: 'fx_title' }],
  });
  assert.deepEqual(roots, [fx.portal]);
  assert.equal(report.evidence.mode, 'live-sources');
  assert.equal(report.page.pageName, 'Widget page');
  assert.deepEqual(report.webTemplates.map((row) => row.name).sort(), ['Main', 'Partial']);
  assert.equal(report.snippets[0].name, 'Banner');
  assert.equal(report.forms[0].entity, 'fx_widget');
  assert.equal(report.forms[0].formXml, null);
  assert.equal(report.tables[0].permissions.effective, 'unknown');
  assert.equal(report.page.access.allowed, undefined);
  assert.deepEqual(report.permissionRules.map((row) => row.roles[0]).sort(), ['Editor', 'Reader']);
  assert.equal(
    report.pageSources.some((row) => row.sourceFile.endsWith('custom_javascript.js')),
    true,
  );
  assert.equal(report.assets.find((row) => row.url === '/widget.css').evidence, 'rendered-asset');
  assert.equal(report.renderedControls[0].evidence, 'rendered-unmapped');
});

test('project-selected Solution metadata provides exact FormXml and field paths; refresh observes source edits', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  const inspector = createSourceInspector({ sourceDir: fx.portal, mirageConfig: { project: fx.project } });
  const { report, roots } = await inspector.inspect('/', {
    controls: [{ tag: 'input', id: 'fx_title', name: 'fx_title' }],
  });
  assert.deepEqual(roots, [fx.portal, fx.solution]);
  assert.equal(
    report.forms[0].formXml.sourceFile,
    path.join(fx.solution, 'Entities/fx_widget/FormXml/main/widget-form.xml'),
  );
  // The FormXml tabs and sections, by name, for the node observer to prove a rendered tab or section.
  assert.deepEqual(report.forms[0].formXml.layout, [{ name: 'GENERAL', sections: ['main'] }]);
  assert.deepEqual(report.componentIndex.forms.find((form) => form.formXml?.id === 'widget-form')?.formXml.layout, [
    { name: 'GENERAL', sections: ['main'] },
  ]);
  assert.equal(report.page.webFormId, null, 'the home page renders no multistep form');
  assert.equal(report.columns[0].name, 'fx_title');
  assert.equal(report.renderedControls[0].field, 'fx_widget.fx_title');
  assert.equal(report.renderedControls[0].sourceFile, path.join(fx.solution, 'Entities/fx_widget/Entity.xml'));
  fs.writeFileSync(path.join(fx.portal, 'content-snippets/Banner.contentsnippet.value.html'), 'Fresh banner');
  inspector.invalidate();
  assert.equal((await inspector.inspect('/')).report.snippets[0].value, 'Fresh banner');
});

// @test-kind contract: missing or mismatched Solution configuration preserves portal inspection and does not select an unrelated project
test('missing or mismatched Solution configuration preserves portal inspection and does not select an unrelated project', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  const sources = await inspectionSources({
    sourceDir: fx.portal,
    mirageConfig: { solutionRoots: [path.join(fx.work, 'missing')] },
  });
  assert.deepEqual(sources.roots, []);
  assert.equal(sources.diagnostics[0].code, 'INSPECT_SOLUTION_UNAVAILABLE');
  const other = inspectionFixture({ ownRepository: true });
  t.after(other.cleanup);
  const mismatched = await inspectionSources({ sourceDir: other.portal, mirageConfig: { project: fx.project } });
  assert.deepEqual(mismatched.roots, []);
  assert.equal(mismatched.diagnostics[0].code, 'INSPECT_PROJECT_UNAVAILABLE');
});

// @test-kind contract: the rendered-page reader runs self-contained in a page realm and keeps only same-origin Web API set names
test('the rendered-page reader runs self-contained in a page realm and keeps only same-origin Web API set names', () => {
  // page.evaluate serializes the function, so module-scope helpers would be missing in the browser.
  const page = {
    document: { children: [], URL: 'https://portal.invalid/' },
    location: new URL('https://portal.invalid/'),
    URL,
    performance: {
      getEntriesByType: () => [
        { name: 'https://portal.invalid/_api/fx_widgets?$top=1' },
        { name: 'https://other.invalid/_api/foreign' },
      ],
    },
  };
  // requestPaths (C27) keeps the same-origin request path without its query; the foreign request stays excluded.
  assert.deepEqual(structuredClone(vm.runInNewContext(`(${inspectRenderedPage})()`, page)), {
    assets: [],
    controls: [],
    apiSets: ['fx_widgets'],
    requestPaths: ['/_api/fx_widgets'],
    ids: [],
    markupTokens: [],
    truncated: false,
  });
});

// @test-kind observation: Power Pages reads an unquoted codecomponent name as the literal control name (paqvilo-developer pcf-parity summary-D, r1 lq-* pages)
test('displayed Liquid code and component manifests do not produce component or operation bindings while emitted raw assets remain discoverable', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  fs.writeFileSync(
    path.join(fx.portal, 'web-pages/home/Home.webpage.copy.html'),
    `{% raw %}{% codecomponent name:missing.Raw %}/_api/hidden_raw {% serverlogic name:'HiddenOperation' %}<script src="/widget.js"></script>{% endraw %}{% comment %}{% codecomponent name:missing.Comment %}/_api/hidden_comment{% endcomment %}{% manifest %}{"description":"{% codecomponent name:missing.Manifest %}"}{% endmanifest %}{% codecomponent name:page.actual_component %}{% serverlogic name:'VisibleOperation' %}`,
  );
  const logicDir = path.join(fx.portal, 'server-logic');
  fs.mkdirSync(logicDir);
  fs.writeFileSync(
    path.join(logicDir, 'HiddenOperation.serverlogic.yml'),
    'adx_serverlogicid: hidden-operation\nadx_name: HiddenOperation',
  );
  fs.writeFileSync(path.join(logicDir, 'HiddenOperation.js'), 'function get() {}');
  fs.writeFileSync(
    path.join(logicDir, 'VisibleOperation.serverlogic.yml'),
    'adx_serverlogicid: visible-operation\nadx_name: VisibleOperation',
  );
  fs.writeFileSync(path.join(logicDir, 'VisibleOperation.js'), 'function get() {}');
  const { report } = await createSourceInspector({ sourceDir: fx.portal }).inspect('/');
  assert.deepEqual(report.apiReferences, []);
  assert.deepEqual(
    report.logic.filter((row) => row.kind === 'server-logic').map((row) => row.name),
    ['VisibleOperation'],
  );
  assert.equal(report.codeComponents.length, 1);
  // Power Pages reads an unquoted name as the control's literal name (paqvilo-developer pcf-parity summary-D, r1).
  assert.equal(report.codeComponents[0].dynamic, false);
  assert.equal(
    report.assets.some((row) => row.url === '/widget.js'),
    true,
  );
  assert.equal(report.unresolved.filter((row) => row.kind === 'code-component').length, 1);
});

// @test-kind observation: Power Pages reads an unquoted codecomponent name as the literal control name (paqvilo-developer pcf-parity summary-D, r1 lq-* pages)
test('unquoted literal PCF IDs open declared manifest/resources, and an unquoted name that matches no control stays unresolved', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  const componentId = '10000000-0000-4000-8000-000000000001';
  const controlDir = path.join(fx.solution, 'Controls/fx_Example.Widget');
  fs.mkdirSync(controlDir, { recursive: true });
  fs.writeFileSync(
    path.join(controlDir, 'ControlManifest.xml'),
    '<manifest><control namespace="Example" constructor="Widget" control-type="standard"><resources><code path="bundle.js" order="1"/></resources></control></manifest>',
  );
  fs.writeFileSync(
    path.join(controlDir, 'ControlManifest.xml.data.xml'),
    '<CustomControl><Name>fx_Example.Widget</Name></CustomControl>',
  );
  fs.writeFileSync(path.join(controlDir, 'bundle.js'), 'window.Example = {};');
  fs.appendFileSync(
    path.join(fx.portal, 'web-pages/home/Home.webpage.copy.html'),
    `{% codecomponent name:${componentId} %}{% codecomponent name: page.component %}`,
  );
  const inspector = createSourceInspector({
    sourceDir: fx.portal,
    mirageConfig: {
      solutionRoots: [fx.solution],
      observed: { codeComponents: { [componentId]: 'fx_Example.Widget' } },
    },
  });
  const { report } = await inspector.inspect('/');
  assert.equal(report.codeComponents[0].schemaName, 'fx_Example.Widget');
  assert.equal(report.codeComponents[0].sourceFile, path.join(controlDir, 'ControlManifest.xml'));
  assert.equal(report.codeComponents[0].resources[0].sourceFile, path.join(controlDir, 'bundle.js'));
  // An unquoted name is the literal control name on Power Pages, never a variable (paqvilo-developer pcf-parity summary-D, r1).
  assert.equal(report.codeComponents[1].dynamic, false);
  assert.equal(report.codeComponents[1].name, 'page.component');
  assert.equal(report.codeComponents[1].sourceFile, undefined);
  assert.equal(
    report.unresolved.some((row) => row.kind === 'code-component' && /No code component/.test(row.reason)),
    true,
  );
});

test('observed component IDs resolve dynamic form references without guessing variable values', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  const pageFile = path.join(fx.portal, 'web-pages/home/Home.webpage.yml');
  fs.writeFileSync(pageFile, fs.readFileSync(pageFile, 'utf8').replace('\nadx_entityformid: widget-edit', ''));
  fs.writeFileSync(
    path.join(fx.portal, 'web-pages/home/Home.webpage.copy.html'),
    '{% entityform name: selected_form %}',
  );
  const inspector = createSourceInspector({ sourceDir: fx.portal, mirageConfig: { solutionRoots: [fx.solution] } });
  assert.equal((await inspector.inspect('/')).report.forms.length, 0);
  const { report } = await inspector.inspect('/', {
    controls: [
      { tag: 'form', formId: 'widget-edit', entity: 'fx_widget' },
      { tag: 'input', id: 'fx_title', name: 'fx_title' },
    ],
  });
  assert.equal(report.forms[0].evidence, 'rendered-component-id');
  assert.equal(
    report.forms[0].formXml.sourceFile,
    path.join(fx.solution, 'Entities/fx_widget/FormXml/main/widget-form.xml'),
  );
  assert.equal(report.renderedControls[1].field, 'fx_widget.fx_title');
});

test('native subgrids and quick views trace child views, tables, fields, action metadata and modal form sources', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  addNativeInspectionFixture(fx);
  const inspector = createSourceInspector({ sourceDir: fx.portal, mirageConfig: { solutionRoots: [fx.solution] } });
  const { report } = await inspector.inspect('/', {
    controls: [
      { tag: 'div', gridId: 'ChildGrid', viewId: 'child-view' },
      { tag: 'span', formId: 'widget-edit', entity: 'fx_widget' },
    ],
  });
  assert.equal(
    report.views.find((view) => view.id === 'child-view').sourceFile,
    path.join(fx.solution, 'Entities/fx_child/SavedQueries/child-view.xml'),
  );
  assert.equal(report.views.find((view) => view.id === 'child-view').evidence, 'rendered-view-id');
  assert.equal(
    report.tables.some((table) => table.logicalName === 'fx_child'),
    true,
  );
  assert.equal(
    report.columns.some((field) => field.entity === 'fx_child' && field.name === 'fx_name'),
    true,
  );
  assert.equal(report.forms.find((form) => form.id === 'widget-edit').evidence, 'rendered-component-id');
  for (const operation of ['create', 'edit', 'read']) {
    const form = report.forms.find((form) => form.id === `child-${operation}`);
    assert.equal(form.evidence, 'configured-modal-form');
    assert.equal(form.formXml.sourceFile, path.join(fx.solution, 'Entities/fx_child/FormXml/main/child-form.xml'));
  }
  assert.equal(
    report.forms.some((form) => form.id === 'stale-modal-id'),
    false,
  );
  const grid = report.nativeComponents.find((control) => control.id === 'ChildGrid');
  const quick = report.nativeComponents.find((control) => control.id === 'ChildQuick');
  assert.equal(quick.ownerFormXmlId, 'widget-form');
  assert.equal(quick.targetFormId, 'quick-form');
  assert.equal(grid.evidence, 'rendered-control-id');
  assert.equal(grid.relationship, 'fx_widget_children');
  assert.equal(
    grid.metadataSources[0].sourceFile,
    path.join(fx.portal, 'basic-forms/Widget.basicform.basicformmetadata.yml'),
  );
  assert.equal(grid.actions.find((action) => action.name === 'DetailsAction').conditional, true);
  assert.equal(
    report.nativeComponents.find((control) => control.id === 'ChildQuick').sourceFile,
    path.join(fx.solution, 'Entities/fx_child/FormXml/quick/quick-form.xml'),
  );
});

test('observed Web API entity sets resolve selected metadata without inventing mappings for portal-only exports', async (t) => {
  const fx = inspectionFixture({ ownRepository: true });
  t.after(fx.cleanup);
  const portalOnly = await createSourceInspector({ sourceDir: fx.portal }).inspect('/', {
    apiSets: ['fx_widgets', 'unexported_sets'],
  });
  assert.equal(portalOnly.report.apiReferences.find((row) => row.name === 'fx_widgets').entity, null);
  const withSolution = await createSourceInspector({
    sourceDir: fx.portal,
    mirageConfig: { solutionRoots: [fx.solution] },
  }).inspect('/', { apiSets: ['fx_widgets', 'unexported_sets'] });
  assert.equal(withSolution.report.apiReferences.find((row) => row.name === 'fx_widgets').entity, 'fx_widget');
  assert.equal(
    withSolution.report.apiReferences.find((row) => row.name === 'fx_widgets').evidence,
    'observed-api-request',
  );
  assert.equal(withSolution.report.apiReferences.find((row) => row.name === 'unexported_sets').entity, null);
});

// @test-kind observation: pcf-parity summary-F section 3, live Power Pages capture of unquoted GUID codecomponent names: a braced id halts and cuts off the rest of the page, upper-case and hyphenless ids render
test('inspection reports a braced code component id as a tag that ends the template', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  const id = '0a0a0a0a-3333-4333-8333-000000000001';
  fs.writeFileSync(
    path.join(fx.portal, 'web-pages/home/Home.webpage.copy.html'),
    `{% codecomponent name:${id.replaceAll('-', '').toUpperCase()} %}{% codecomponent name:{${id}} %}`,
  );
  const controlDir = path.join(fx.solution, 'Controls/fx_Example.Probe');
  fs.mkdirSync(controlDir, { recursive: true });
  fs.writeFileSync(
    path.join(controlDir, 'ControlManifest.xml'),
    '<manifest><control namespace="Example" constructor="Probe" control-type="standard"><resources><code path="bundle.js" order="1"/></resources></control></manifest>',
  );
  fs.writeFileSync(
    path.join(controlDir, 'ControlManifest.xml.data.xml'),
    '<CustomControl><Name>fx_Example.Probe</Name></CustomControl>',
  );
  fs.writeFileSync(path.join(controlDir, 'bundle.js'), 'window.Example = {};');
  const { report } = await createSourceInspector({
    sourceDir: fx.portal,
    mirageConfig: { solutionRoots: [fx.solution], observed: { codeComponents: { [id]: 'fx_Example.Probe' } } },
  }).inspect('/');
  assert.deepEqual(
    report.codeComponents.map((row) => [row.schemaName, row.refused]),
    [
      ['fx_Example.Probe', undefined],
      ['fx_Example.Probe', 'PCF_LIQUID_NAME_BRACED'],
    ],
  );
  assert.deepEqual(
    report.unresolved.filter((row) => row.kind === 'code-component').map((row) => [row.expression, row.reason]),
    [
      [
        `{% codecomponent name:{${id}} %}`,
        'Power Pages renders nothing for a control id in braces and ends the rest of the template: write the id without braces.',
      ],
    ],
  );
});

// @test-kind contract: live inspection reads the deployment profile named for the live environment; Mirage keeps its default
test('live inspection reads the deployment profile of the selected live environment, Mirage keeps the configured default', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  const page = (name) =>
    `adx_webpage:\n  - adx_webpageid: 11111111-2222-3333-4444-555555555555\n    adx_customjavascript: 'window.${name}=1;'\n`;
  fs.writeFileSync(path.join(fx.work, 'alpha.yml'), page('alpha'));
  fs.writeFileSync(path.join(fx.work, 'beta.yml'), page('beta'));
  const deploymentProfiles = resolveDeploymentProfiles(
    { default: 'alpha', profiles: { alpha: { pages: 'alpha.yml' }, beta: { pages: 'beta.yml' } } },
    fx.work,
  );
  const of = (extra) => inspectionSources({ sourceDir: fx.portal, mirageConfig: { deploymentProfiles }, ...extra });
  const observed = { loginPath: '/SignIn', profiles: { beta: { loginPath: '/Account/Login' } } };
  const loginPath = async (extra) =>
    (await of({ mirageConfig: { deploymentProfiles, observed }, ...extra })).observed.loginPath;
  assert.equal(await loginPath({ envName: 'beta' }), '/Account/Login', 'observed settings follow the same profile');
  assert.equal(await loginPath({ envName: 'beta', mirage: true }), '/SignIn');
  const live = await of({ envName: 'beta' });
  assert.equal(live.deploymentProfile, 'beta');
  assert.equal(path.basename(live.deploymentProfileFile ?? ''), 'beta.yml');
  assert.equal(
    (await of({ envName: 'Beta' })).deploymentProfile,
    'beta',
    'environment names compare case-insensitively',
  );
  assert.equal((await of({ envName: 'beta', mirage: true })).deploymentProfile, 'alpha', 'Mirage keeps its default');
  const unmatched = await of({ envName: 'gamma' });
  assert.equal(unmatched.deploymentProfile, 'alpha', 'no profile for the environment: the configured default, stated');
  assert.ok(unmatched.diagnostics.some((row) => row.code === 'INSPECT_PROFILE_NOT_FOR_ENVIRONMENT'));
});

// @test-kind contract: a linked project uses the catalogue site's deployment profiles first, as the runtime does
test('inspection keeps catalogue Pages files and inherited observations when the site links a project', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  fs.writeFileSync(path.join(fx.work, 'base.yml'), '{}');
  const deploymentProfiles = resolveDeploymentProfiles(
    { default: 'base', profiles: { base: { pages: 'base.yml' }, qa: { extends: 'base' } } },
    fx.work,
  );
  const observed = { loginPath: '/site', profiles: { base: { loginPath: '/base' }, qa: { searchPage: 'summary' } } };
  const mirageConfig = { project: fx.project, deploymentProfiles, observed };
  const inspect = (mirage) => inspectionSources({ sourceDir: fx.portal, envName: 'qa', mirage, mirageConfig });
  const live = await inspect(false);
  assert.equal(live.selection.rule, 'project');
  assert.equal(live.deploymentProfile, 'qa');
  assert.equal(live.deploymentProfileFile, path.join(fx.work, 'base.yml'));
  assert.equal(live.observed.loginPath, '/base');
  assert.equal(live.observed.searchPage, 'summary');

  fs.appendFileSync(fx.project, 'deploymentProfiles: { default: other, profiles: { other: {} } }\n');
  const local = await inspect(true);
  assert.equal(local.selection.rule, 'project');
  assert.equal(local.deploymentProfile, 'base');
  assert.equal(local.observed.loginPath, '/base');
  assert.equal(local.observed.searchPage, undefined);
});

// @test-kind contract: an environment that names the export's Pages profile it is uploaded with is compared with the export and that profile only, never with a Mirage profile holding local-only patches
test("a live environment's own export deployment profile is its baseline; a Mirage profile's local-only patch is not", async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  fs.mkdirSync(path.join(fx.portal, 'deployment-profiles'), { recursive: true });
  fs.writeFileSync(
    path.join(fx.portal, 'deployment-profiles', 'beta.deployment.yml'),
    'adx_contentsnippet:\n  - adx_contentsnippetid: banner\n    adx_value: Deployed banner\n',
  );
  // The Mirage profile named like the environment: the deployed patch plus a local-only adapter.
  fs.writeFileSync(
    path.join(fx.work, 'beta-local.json'),
    JSON.stringify({ adx_contentsnippet: [{ adx_contentsnippetid: 'banner', adx_value: 'Local adapter banner' }] }),
  );
  const deploymentProfiles = resolveDeploymentProfiles(
    { default: 'beta', profiles: { beta: { pages: 'beta-local.json' } } },
    fx.work,
  );
  const cfg = (extra) => ({ sourceDir: fx.portal, mirageConfig: { deploymentProfiles }, envName: 'beta', ...extra });
  const banner = async (extra) => {
    const index = await createSourceInspector(cfg(extra)).sourceIndexFor('/');
    return [...index.sources.values()].find((row) => row.kind === 'contentsnippet' && row.fieldPath?.[0] === 'value')
      ?.text;
  };
  // Without a file of the export, the profile that the configuration declares is the one the environment names.
  for (const spelled of ['gamma', 'Gamma', 'gamma.deployment.yml']) {
    const declared = cfg({ environmentDeploymentProfile: spelled, envName: 'uat' });
    declared.mirageConfig = {
      deploymentProfiles: resolveDeploymentProfiles({ profiles: { gamma: { pages: 'beta-local.json' } } }, fx.work),
    };
    assert.equal((await inspectionSources(declared)).deploymentProfile, 'gamma', spelled);
  }
  const live = await inspectionSources(cfg({ environmentDeploymentProfile: 'beta' }));
  assert.equal(live.deploymentProfile, 'beta');
  assert.equal(live.deploymentProfileFile, null, 'the profile is read from the export, not from a Mirage mapping');
  assert.equal(await banner({ environmentDeploymentProfile: 'beta' }), 'Deployed banner');
  assert.equal(
    await banner({}),
    'Local adapter banner',
    'without the setting: the Mirage profile named like the environment',
  );
  assert.equal(
    await banner({ environmentDeploymentProfile: 'beta', mirage: true }),
    'Local adapter banner',
    'in front of Mirage the local profile is what Mirage serves',
  );
});
