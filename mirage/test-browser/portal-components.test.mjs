// @test-kind contract: portal scripts read linked grid column names and local Power BI handles on loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { formCells } from '../lib/native-services.mjs';
import { model, parentId } from '../test/fixtures/subgrid.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { signInContext } from '../testing/session.mjs';
import { sharedBrowser } from './shared-browser.mjs';

const browser = sharedBrowser({ headless: true });

async function portalPage(t, content, { files, solution, ...options } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-components-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const sources = {
    'website.yml': 'adx_websiteid: site\nadx_name: Components',
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: main',
    'Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_webtemplateid: content',
    'Content.webtemplate.yml': 'adx_webtemplateid: content\nadx_name: Content',
    'Content.webtemplate.source.html': content,
    ...files,
  };
  for (const [file, text] of Object.entries(sources)) await fs.writeFile(path.join(root, file), text);
  const solutionDir = path.join(root, 'solution');
  for (const [file, text] of Object.entries(solution ?? {})) {
    await fs.mkdir(path.dirname(path.join(solutionDir, file)), { recursive: true });
    await fs.writeFile(path.join(solutionDir, file), text);
  }
  const app = await createSimulator({
    sourceDir: root,
    watch: false,
    port: 0,
    stateFile: path.join(root, 'state.json'),
    ...(solution ? { solutionRoots: [solutionDir] } : {}),
    ...options,
  });
  ownedFixture(t).add(() => app.close());
  const page = await browser.page(t);
  const external = [],
    errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => {
    const origin = new URL(route.request().url()).origin;
    if (origin === new URL(app.url).origin) return route.continue();
    external.push(origin);
    return route.abort();
  });
  return { app, page, external, errors };
}

const report =
  '{% powerbi authentication_type:"powerbiembedded" path:"https://app.powerbi.com/groups/00000000-0000-0000-0000-000000000001/reports/00000000-0000-0000-0000-000000000002/ReportSection" %}';

test('Power BI containers expose isolated report events, filters, reload and print without external requests', async (t) => {
  const { app, page, external, errors } = await portalPage(
    t,
    report +
      report +
      `<script>
    const first = document.querySelector('.powerbi');
    const report = window.powerbi.get(first);
    window.events = [];
    report.on('loaded', () => events.push('loaded'));
    report.on('rendered', () => events.push('rendered'));
    </script>`,
    { observed: { powerBiOutput: 'placeholder', evidence: 'Invented site that shows its reports' } },
  );
  await page.goto(app.url);
  assert.equal(await page.locator('.powerbi.portal-pbi-embedded.paqvilo-powerbi-placeholder').count(), 2);
  assert.equal(await page.locator('iframe[src*="app.powerbi.com"]').count(), 0);
  assert.deepEqual(await page.evaluate(() => window.events), ['loaded', 'rendered']);
  const result = await page.evaluate(async () => {
    const [first, second] = document.querySelectorAll('.powerbi');
    const a = window.powerbi.get(first),
      b = window.powerbi.get(second);
    const removed = () => window.events.push('removed');
    a.on('loaded', removed);
    a.off('loaded', removed);
    await a.setFilters([{ target: { table: 'Widget', column: 'Code' } }]);
    const filters = await a.getFilters();
    const others = await b.getFilters();
    await a.reload();
    a.off('rendered');
    await a.reload();
    await a.print();
    return { filters, others, after: await a.getFilters(), events: window.events };
  });
  assert.deepEqual(result, {
    filters: [{ target: { table: 'Widget', column: 'Code' } }],
    others: [],
    after: [],
    events: ['loaded', 'rendered', 'rendered', 'loaded', 'rendered', 'loaded'],
  });
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
});

test('a trusted embed fixture supplies its own markup without installing the compatibility client', async (t) => {
  const { app, page, errors } = await portalPage(t, report, {
    packs: [
      {
        id: 'local-report',
        name: 'Local report',
        description: 'Local report',
        matches: () => true,
        presets: () => ({}),
        serviceFixtures: { powerBi: { embed: () => ({ html: '<div class="powerbi">Custom report</div>' }) } },
      },
    ],
  });
  await page.goto(app.url);
  assert.equal(await page.locator('.powerbi').textContent(), 'Custom report');
  assert.equal(await page.evaluate(() => typeof window.powerbi), 'undefined');
  assert.deepEqual(errors, []);
});

const viewId = '31111111-1111-4111-8111-111111111111';
const fetchXml =
  '<fetch><entity name="child"><attribute name="childkey"/><attribute name="quantity"/><link-entity name="parent" from="parentkey" to="parentlookup" alias="pw" link-type="outer"><attribute name="serialnumber"/></link-entity></entity></fetch>';
const entity = (table, attributes) =>
  `<Entity><Name>${table}</Name><EntityInfo><entity Name="${table}"><PrimaryIdAttribute>${table}key</PrimaryIdAttribute><attributes>${[[table + 'key', 'primarykey', 'Identifier'], ...attributes].map(([name, type, label]) => `<attribute PhysicalName="${name}"><Name>${name}</Name><Type>${type}</Type><displaynames><displayname description="${label}" languagecode="1033"/></displaynames></attribute>`).join('')}</attributes></entity></EntityInfo></Entity>`;

test('subgrids and lists qualify linked headers in the layout and table unless explicitly overridden', async (t) => {
  const { state, schemas } = model();
  state.tables.parent[0].serialnumber = 'ABC';
  state.tables.child[0].quantity = 42;
  Object.assign(
    formCells(schemas.parent).find((cell) => cell.id === 'Children'),
    { fetchXml, viewId, fields: [{ name: 'quantity' }, { name: 'pw.serialnumber' }] },
  );
  const list = (name, id) => `adx_entitylistid: ${id}\nadx_name: ${name}\nadx_entityname: child\nadx_view: ${viewId}`;
  const { app, page, errors } = await portalPage(
    t,
    `{% entityform name: "Parent" %}<div id="default">{% include 'entity_list' key: 'Default' %}</div><div id="custom">{% include 'entity_list' key: 'Custom' %}</div>`,
    {
      initial: state,
      files: {
        'Parent.basicform.yml':
          'adx_entityformid: parent\nadx_name: Parent\nadx_entityname: parent\nadx_mode: 100000001',
        'Default.list.yml': list('Default', '41111111-1111-4111-8111-111111111111'),
        'Custom.list.yml':
          list('Custom', '51111111-1111-4111-8111-111111111111') +
          `\nadx_settings: '{"ColumnOverrides":[{"AttributeLogicalName":"pw.serialnumber","DisplayName":[{"LCID":1033,"Value":"Custom identifier"}]}]}'`,
      },
      solution: {
        'Other/Solution.xml':
          '<ImportExportXml><SolutionManifest><UniqueName>InventedGrid</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
        'Entities/child/Entity.xml': entity('child', [
          ['quantity', 'int', 'Quantity'],
          ['parentlookup', 'lookup', 'Parent Widget'],
        ]),
        'Entities/parent/Entity.xml': entity('parent', [['serialnumber', 'nvarchar', 'Serial Number']]),
        [`Entities/child/SavedQueries/{${viewId}}.xml`]: `<savedquery><savedqueryid>{${viewId}}</savedqueryid><fetchxml>${fetchXml}</fetchxml><layoutxml><grid><row id="childkey"><cell name="quantity" width="100"/><cell name="pw.serialnumber" width="150"/></row></grid></layoutxml></savedquery>`,
      },
    },
  );
  await signInContext(page.context(), app, 'editor', { roles: ['Editor'] });
  await page.goto(app.url + '/?id=' + parentId);
  for (const id of ['Children', 'default', 'custom']) {
    const grid = page.locator('#' + id + ' .entity-grid');
    const expected = id === 'custom' ? 'Custom identifier' : 'Serial Number (Parent Widget)';
    const [layout] = JSON.parse(Buffer.from(await grid.getAttribute('data-view-layouts'), 'base64').toString('utf8'));
    assert.deepEqual(
      layout.Columns.map((column) => column.Name),
      ['Quantity', expected],
      id,
    );
    assert.equal(layout.Columns[1].Metadata.DisplayName.UserLocalizedLabel.Label, 'Serial Number');
    await grid.locator('tbody tr[data-id]').first().waitFor();
    const header = grid.locator('th[data-logicalname="pw.serialnumber"] a');
    assert.equal(await header.getAttribute('aria-label'), expected);
    assert.equal(await header.evaluate((link) => link.firstChild.textContent.trim()), expected);
    assert.equal(await grid.locator('th a').first().getAttribute('aria-label'), 'Quantity');
  }
  assert.deepEqual(errors, []);
});
