// @test-kind unproven: local models of the Liquid render budget and the FetchXML render cache; no native recording is replayed by these tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { choiceColumnsOf, choiceTextRow, createPortalRenderer } from '../lib/liquid.mjs';
import { DataStore } from '../lib/data.mjs';
import { FetchRenderCache } from '../lib/fetch-render-cache.mjs';
import { renderSettings } from '../lib/render-settings.mjs';
import { mirageSettings } from '../../lense/config-schema.mjs';
import { resolveMirageConfig } from '../../lense/config.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const guid = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const portal = { templates: {}, pages: [], snippets: {}, settings: {} };
function fixture() {
  return {
    settings: { permissionMode: 'permissive' },
    mappings: {
      parent: { idColumn: 'parentid' },
      child: { idColumn: 'childid', fields: { parentid: { dataverseType: 'lookup', targets: ['parent'] } } },
      grandchild: { idColumn: 'grandchildid', fields: { childid: { dataverseType: 'lookup', targets: ['child'] } } },
    },
    tables: {
      parent: [{ parentid: guid(1) }],
      child: Array.from({ length: 40 }, (_, i) => ({
        childid: guid(100 + i),
        parentid: { id: guid(1), logical_name: 'parent' },
      })),
      grandchild: Array.from({ length: 480 }, (_, i) => ({
        grandchildid: guid(1000 + i),
        childid: { id: guid(100 + Math.floor(i / 12)), logical_name: 'child' },
      })),
    },
  };
}
const template = `{% fetchxml parents %}<fetch><entity name="parent"><attribute name="parentid"/></entity></fetch>{% endfetchxml %}
{% for parent in parents.results.entities %}
{% fetchxml children %}<fetch><entity name="child"><attribute name="childid"/><filter><condition attribute="parentid" operator="eq" value="{{parent.parentid}}"/></filter></entity></fetch>{% endfetchxml %}
{% for child in children.results.entities %}
{% fetchxml grandchildren %}<fetch><entity name="grandchild"><attribute name="grandchildid"/><filter><condition attribute="childid" operator="eq" value="{{child.childid}}"/></filter></entity></fetch>{% endfetchxml %}
{% for grandchild in grandchildren.results.entities %}[{{grandchild.grandchildid}}]{% endfor %}
{% endfor %}{% endfor %}`;

test('three nested fetch loops render 40 x 12 records within the budget and reuse permission-filtered row inputs', async () => {
  const state = fixture();
  for (let i = 0; i < 5000; i++)
    state.tables.grandchild.push({ grandchildid: guid(10000 + i), childid: { id: guid(999), logical_name: 'child' } });
  const store = new DataStore({ state });
  const reads = new Map(),
    original = store.rows.bind(store);
  store.rows = (name, identity) => {
    reads.set(name, (reads.get(name) ?? 0) + 1);
    return original(name, identity);
  };
  // The product's default render time limit applies; the read counts below show the bounded work.
  const renderer = createPortalRenderer(portal, {
    fetchXml: (xml, identity, _request, options) => store.fetchXml(xml, identity ?? {}, options),
  });
  const html = await renderer.renderString(template);
  assert.equal((html.match(/\[/g) ?? []).length, 480);
  assert.deepEqual(Object.fromEntries(reads), { parent: 1, child: 1, grandchild: 1 });
});

test('a small budget checks even the final async node and remains a render error', async (t) => {
  let elapsed = 1000;
  t.mock.method(Date, 'now', () => elapsed);
  let invoked = false;
  const renderer = createPortalRenderer(portal, {
    render: { timeLimitMs: 20 },
    fetchXml: async () => {
      invoked = true;
      elapsed += 21;
      return { entities: [] };
    },
  });
  await assert.rejects(
    renderer.renderString(
      '{% fetchxml x %}<fetch><entity name="parent"/></fetch>{% endfetchxml %}{% assign read = x.results %}',
    ),
    (error) => error.renderLimit === true && /local render time limit of 20 ms exceeded/.test(error.message),
  );
  assert.equal(invoked, true);
});

test('a render cache preserves every RetrieveMultiple plugin invocation', async () => {
  const store = new DataStore({ state: fixture() }),
    cache = new FetchRenderCache();
  let calls = 0;
  store.setPluginPipeline(() => {
    calls++;
  });
  const query = '<fetch><entity name="parent"/></fetch>';
  for (let i = 0; i < 2; i++)
    await store.readOperation(() => store.fetchXml(query, { admin: true }, { fetchCache: cache }));
  assert.equal(calls, 6);
});

// @test-kind contract: Mirage's render settings validation and resolution (catalogue, site options, programmatic); no native behaviour is claimed.
test('render settings validate catalogue defaults and site options and resolve programmatically', () => {
  assert.deepEqual(renderSettings(), { timeLimitMs: 60000 });
  for (const label of ['defaults.mirage', 'sites.demo.mirage']) {
    mirageSettings({ render: { timeLimitMs: 120000 } }, label);
    assert.throws(
      () => mirageSettings({ render: { timeLimitMs: 0 } }, label),
      /mirage\.render\.timeLimitMs must be an integer/,
    );
  }
  assert.deepEqual(
    resolveMirageConfig({ render: { timeLimitMs: 120000 } }, { configDir: process.cwd(), sourceRoot: process.cwd() })
      .render,
    { timeLimitMs: 120000 },
  );
  for (const value of [null, []]) assert.throws(() => renderSettings(value), /mirage\.render must be an object/);
  assert.throws(() => renderSettings({ unknown: 1 }), /Unknown setting mirage\.render\.unknown/);
  for (const value of [{ timeLimitMs: 0 }, { timeLimitMs: Infinity }, { timeLimitMs: 1.5 }, { timeLimitMs: '5000' }])
    assert.throws(() => renderSettings(value), /timeLimitMs must be an integer/, JSON.stringify(value));
});

test('render caches invalidate for mutations and identities, preserve returned totals and do not cache results', async () => {
  const state = fixture();
  state.settings.permissionMode = 'enforce';
  state.permissions = [
    { entity: 'child', scope: 'contact', field: 'owner', roles: ['reader'], operations: ['read', 'update'] },
  ];
  state.tables.child = [
    { childid: guid(100), owner: 'one', parentid: guid(1) },
    { childid: guid(101), owner: 'two', parentid: guid(1) },
  ];
  const store = new DataStore({ state }),
    cache = new FetchRenderCache();
  const query =
    '<fetch><entity name="child"><attribute name="childid"/><filter><condition attribute="parentid" operator="eq" value="' +
    guid(1) +
    '"/></filter></entity></fetch>';
  const read = (identity) => store.fetchXml(query, identity, { fetchCache: cache });
  assert.deepEqual(
    read({ contactId: 'one', roles: ['reader'] }).entities.map((row) => row.childid),
    [guid(100)],
  );
  assert.deepEqual(
    read({ contactId: 'two', roles: ['reader'] }).entities.map((row) => row.childid),
    [guid(101)],
  );
  const result = read({ admin: true });
  result.entities.length = 0;
  assert.equal(read({ admin: true }).entities.length, 2);
  const plans = cache.plans.size;
  read({ admin: true });
  assert.equal(cache.plans.size, plans, 'identical compiled XML reuses its plan');
  await store.update('child', guid(100), { parentid: guid(2) }, { admin: true });
  assert.equal(read({ admin: true }).entities.length, 1);
  assert.equal(cache.plans.size, plans);
  assert.deepEqual(
    read({ contactId: 'two', roles: new Set(['reader']) }).entities.map((row) => row.childid),
    [guid(101)],
  );
  assert.deepEqual(read({ contactId: 'two', roles: new Set(['outsider']) }).entities, []);
});

// @test-kind contract: the page converts the user once, consulting metadata only for arrays and bare dates.
test('Liquid reads column types only for values whose representation depends on them', () => {
  const reads = [];
  const fields = new Proxy(
    { topics: { dataverseType: 'multiselectpicklist' }, starts: { dataverseType: 'datetime' } },
    {
      get(target, key) {
        reads.push(key);
        return target[key];
      },
    },
  );
  const metadata = { entities: { contact: { fields } } };
  const page = { id: 'home', name: 'Home', url: '/', parentId: null };
  const renderer = createPortalRenderer({ ...portal, pages: [page] }, { metadata });
  renderer.contextForPage(page); // Build the source index before measuring record conversions.
  const input = {
    id: guid(1),
    roles: ['Reader'],
    topics: [1, 2],
    starts: '2026-02-01',
    caption: '2026-02-01',
    time: '2026-02-01T12:34:56Z',
    name: 'Example',
    count: 2,
    note: null,
  };
  reads.length = 0;
  const { user } = renderer.contextForPage(page, '/', { user: input });
  assert.equal(user.topics, '1,2');
  assert.deepEqual(user.roles, input.roles);
  assert.equal(user.starts.toISOString(), '2026-02-01T00:00:00.000Z');
  assert.equal(user.caption, input.caption);
  assert.equal(user.time.toISOString(), '2026-02-01T12:34:56.000Z');
  assert.deepEqual(reads, ['roles', 'topics', 'starts', 'caption']);

  reads.length = 0;
  assert.deepEqual(choiceTextRow(input, choiceColumnsOf(metadata, 'contact')), { ...input, topics: '1,2' });
  assert.deepEqual(reads, ['roles', 'topics']);
});

// @test-kind contract: page references use the first matching component from this render's export.
test('page references index each component list once and pick up replacements between renders', () => {
  let reads = 0;
  const forms = Array.from({ length: 40 }, (_, index) => ({
    get id() {
      reads++;
      return 'form' + index;
    },
    name: 'Form ' + index,
  }));
  const pages = forms.map((_, index) => ({
    id: 'p' + index,
    name: 'Page ' + index,
    url: index ? '/p' + index + '/' : '/',
    parentId: index ? 'p0' : null,
    formId: 'FORM' + index,
    metadata: { adx_entityform: 'form' + index },
  }));
  forms.push({ id: 'form1', name: 'Duplicate' });
  const renderer = createPortalRenderer({ ...portal, pages, forms });
  const render = () => renderer.contextForPage(pages[1], '/p1/');
  render();
  reads = 0;
  const context = render();
  assert.equal(context.page.adx_entityform.name, 'Form 1');
  assert.equal(context.sitemap['/p39/'].adx_entityform.name, 'Form 39');
  assert.ok(reads <= forms.length * 2, `read ${reads} ids for ${forms.length} forms`);
  forms[1] = { id: 'form1', name: 'Replacement' };
  assert.equal(render().page.adx_entityform.name, 'Replacement');
});

// @test-kind contract: all shortcuts share the page lookup built for this render.
test('adding shortcuts to the sitemap does not rescan the page array', () => {
  const home = { id: 'home', name: 'Home', url: '/', parentId: null };
  const page = { id: 'child', name: 'Child', title: 'Child', url: '/child/', parentId: home.id };
  let reads = 0;
  const pages = new Proxy([home, page], {
    get(target, key) {
      if (key === '0') reads++;
      return target[key];
    },
  });
  const shortcuts = [];
  const renderer = createPortalRenderer({ ...portal, pages, shortcuts, webFiles: [] });
  renderer.contextForPage(home);
  reads = 0;
  assert.equal(renderer.contextForPage(home).page.children.length, 1);
  const baseline = reads;
  for (const title of ['First', 'Second'])
    shortcuts.push({ id: title, title, url: page.url, parentId: home.id, targetPageId: page.id, metadata: {} });
  reads = 0;
  const children = renderer.contextForPage(home).page.children;
  assert.deepEqual(
    children.map((child) => child.title),
    ['Child', 'First', 'Second'],
  );
  assert.equal(reads, baseline);
});

// @test-kind contract: the render cache needs a row position index only to merge non-GUID candidates into storage order.
test('GUID-only fetch indexes avoid a second map while mixed identifiers keep their original order', () => {
  const cache = new FetchRenderCache();
  const indexed = [{ owner: guid(1) }, { owner: null }, { owner: guid(2) }, { owner: { id: guid(1) } }];
  // The first equality on a column reads the rows themselves; the second one builds the index.
  assert.deepEqual(cache.equalRows(indexed, 'owner', guid(1)), [indexed[0], indexed[3]]);
  assert.equal(cache.indexes.get(indexed).get('owner'), null);
  assert.deepEqual(cache.equalRows(indexed, 'owner', guid(1)), [indexed[0], indexed[3]]);
  assert.equal(cache.indexes.get(indexed).get('owner').positions, undefined);

  const mixed = [{ owner: 'a' }, indexed[0], indexed[2], { owner: 'b' }, indexed[3]];
  assert.deepEqual(cache.equalRows(mixed, 'owner', guid(1)), [mixed[0], mixed[1], mixed[3], mixed[4]]);
  assert.deepEqual(cache.equalRows(mixed, 'owner', guid(2)), [mixed[0], mixed[2], mixed[3]]);
  assert.deepEqual(cache.equalRows(mixed, 'owner', guid(1)), [mixed[0], mixed[1], mixed[3], mixed[4]]);
  assert.ok(cache.indexes.get(mixed).get('owner').positions instanceof Map);
});

test('indexed equality retains GUID decorations, OR predicates, paging totals and invented identifier behavior', () => {
  const state = fixture(),
    cache = new FetchRenderCache();
  state.tables.child.push({ childid: guid(200), parentid: guid(2) });
  const store = new DataStore({ state });
  for (const filter of [
    `<filter><condition attribute="parentid" operator="eq" value="{${guid(1)}}"/></filter>`,
    `<filter type="or"><condition attribute="parentid" operator="eq" value="${guid(1)}"/><condition attribute="parentid" operator="eq" value="${guid(2)}"/></filter>`,
    '<filter><condition attribute="parentid" operator="eq" value="invented"/></filter>',
  ]) {
    const xml = `<fetch count="5" returntotalrecordcount="true"><entity name="child"><attribute name="childid"/>${filter}</entity></fetch>`;
    assert.deepEqual(store.fetchXml(xml, {}, { fetchCache: cache }), store.fetchXml(xml));
  }
});

// @test-kind contract: Mirage's own runtime answers its status while a render is running, and its configured render limit ends a render; no native behaviour is claimed.
test('runtime answers status after a render has begun and before a long Liquid loop completes', async (t) => {
  // The long render must finish however slow the host: it runs under the largest limit the setting accepts, so no
  // elapsed time decides this half. The limit that must expire is the 5 ms one below.
  const UNREACHED_LIMIT_MS = 3_600_000;
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-render-budget-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Invented render fixture',
    'web-pages/home/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: main',
    'page-templates/Main.pagetemplate.yml':
      'adx_pagetemplateid: main\nadx_name: Main\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: false',
    'web-templates/main/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'web-templates/main/Main.webtemplate.source.html': template + '{% for i in (1..75000) %}{{ i }}{% endfor %}',
  };
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
  const app = await createSimulator({
    sourceDir: root,
    initial: fixture(),
    watch: false,
    render: { timeLimitMs: UNREACHED_LIMIT_MS },
  });
  ownedFixture(t).add(() => app.close());
  const started = Promise.withResolvers(),
    original = app.store.fetchXml.bind(app.store);
  app.store.fetchXml = (...args) => {
    started.resolve();
    return original(...args);
  };
  let complete = false;
  const page = fetch(app.url).then(async (response) => {
    const html = await response.text();
    complete = true;
    return { status: response.status, html };
  });
  await started.promise;
  const status = await fetch(new URL('/_sim/api/status', app.url));
  assert.equal(status.status, 200);
  assert.equal(complete, false, 'status must respond during the active render');
  assert.deepEqual((await status.json()).render, { timeLimitMs: UNREACHED_LIMIT_MS });
  const rendered = await page;
  assert.equal(rendered.status, 200);
  assert.match(rendered.html, /75000/);
  const limited = await createSimulator({
    sourceDir: root,
    initial: fixture(),
    watch: false,
    render: { timeLimitMs: 5 },
  });
  ownedFixture(t).add(() => limited.close());
  const failed = await fetch(limited.url);
  assert.equal(failed.status, 500);
  assert.match(await failed.text(), /Error ID # \[/);
  // The error page names no reason; the finding does.
  assert.ok(
    limited.state().diagnostics.some(({ message }) => /local render time limit of 5 ms exceeded/.test(message)),
    JSON.stringify(limited.state().diagnostics),
  );
});
