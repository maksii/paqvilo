// @test-kind contract: paqvilo mirage app-inventory and modelDrivenInventory (mirage/docs/model-driven-apps.md, "Inventory of the apps")
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { hostedCli } from '../../test/helpers/cli-host.mjs';
import { contosoCatalogue } from '../../test/helpers/small-portal.mjs';
import fs from 'node:fs/promises';
import { modelDrivenInventory } from '../api.mjs';
import { modelDrivenFixture } from './model-driven-fixture.mjs';

const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));

test('the inventory names the site map, tables, forms and views of an app and every part that the local app does not support', async (t) => {
  const { solutionDir } = await modelDrivenFixture(t, { defer: true, stateFile: false });
  const { apps, unsupportedFeatures, diagnostics } = await modelDrivenInventory({ solutionRoots: [solutionDir] });
  assert.deepEqual(diagnostics, []);
  assert.ok(unsupportedFeatures.includes('scripts'));
  assert.equal(apps.length, 1);
  const [app] = apps;
  assert.deepEqual([app.uniqueName, app.name], ['x_example', 'Example workspace']);
  assert.deepEqual(
    app.siteMap[0].groups[0].items.map(({ id, supported }) => [id, supported]),
    [
      ['items', true],
      ['external', false],
    ],
  );
  const item = app.tables.find(({ name }) => name === 'x_item');
  assert.deepEqual([item.imported, item.forms[0].name, item.views[0].name], [true, 'Information', 'Stocked items']);
  assert.deepEqual(
    app.unsupported.map(({ kind, name }) => [kind, name]),
    [
      ['site-map', 'external'],
      ['form-control', 'unimplemented'],
    ],
  );
  assert.ok(app.unsupported.every(({ reason }) => reason));
  assert.equal(app.counts.unsupported, 2);
});

test('the inventory and the running app agree on the pages, tables, forms and views', async (t) => {
  const { sim, solutionDir } = await modelDrivenFixture(t, { stateFile: false });
  const { apps } = await modelDrivenInventory({ solutionRoots: [solutionDir] });
  const running = await (await fetch(`${sim.url}/_apps/api`)).json();
  const served = running.apps.find(({ uniqueName }) => uniqueName === 'x_example');
  assert.ok(served, JSON.stringify(running).slice(0, 400));
  assert.equal(served.id, apps[0].id);
});

const edit = async (file, change) => fs.writeFile(file, change(await fs.readFile(file, 'utf8')));

test('a standard table that no Solution exports is what the running app serves, and no unsupported part', async (t) => {
  const { solutionDir, start } = await modelDrivenFixture(t, { defer: true, stateFile: false });
  await edit(path.join(solutionDir, 'AppModules/x_example/AppModule.xml'), (text) =>
    text.replace(
      '</AppModuleComponents>',
      '<AppModuleComponent type="1" schemaName="account"/><AppModuleComponent type="1" schemaName="x_absent"/></AppModuleComponents>',
    ),
  );
  await edit(path.join(solutionDir, 'AppModuleSiteMaps/x_example/AppModuleSiteMap.xml'), (text) =>
    text.replace(
      '</Group>',
      '<SubArea Id="accounts" Entity="account"/><SubArea Id="absent" Entity="x_absent"/></Group>',
    ),
  );
  const { apps } = await modelDrivenInventory({ solutionRoots: [solutionDir] });
  const [app] = apps;
  const table = (name) => app.tables.find((item) => item.name === name);
  assert.deepEqual([table('account').imported, table('account').standard], [false, true]);
  assert.ok(table('account').columns > 0);
  assert.deepEqual([table('x_absent').imported, table('x_absent').standard], [false, undefined]);
  assert.deepEqual(
    app.unsupported.filter(({ kind }) => kind !== 'form-control').map(({ kind, name }) => [kind, name]),
    [
      ['site-map', 'external'],
      ['site-map', 'x_absent'],
      ['table', 'x_absent'],
    ],
  );
  const sim = await start();
  const running = await (await fetch(`${sim.url}/_apps/api`)).json();
  const items = (areas) =>
    areas.flatMap(({ groups }) => groups.flatMap((group) => group.items.map(({ id, supported }) => [id, supported])));
  const served = running.apps.find(({ uniqueName }) => uniqueName === 'x_example');
  assert.deepEqual(items(app.siteMap), items(served.navigation));
});

test('two apps that select different views of one table keep their own', async (t) => {
  const { solutionDir } = await modelDrivenFixture(t, { defer: true, stateFile: false });
  const view = (number) => `88888888-8888-4888-8888-${String(number).padStart(12, '0')}`;
  const views = path.join(solutionDir, 'Entities/x_item/SavedQueries');
  const first = await fs.readFile(path.join(views, 'items.xml'), 'utf8');
  for (const [number, name] of [
    [1, 'First items'],
    [2, 'Second items'],
  ])
    await fs.writeFile(
      path.join(views, `view${number}.xml`),
      first
        .replace(/<savedqueryid>[^<]*/, `<savedqueryid>{${view(number)}}`)
        .replace('<isdefault>1', '<isdefault>0')
        .replace('Stocked items', name),
    );
  const source = path.join(solutionDir, 'AppModules/x_example/AppModule.xml');
  const app = await fs.readFile(source, 'utf8');
  const select = (number) =>
    app.replace(
      '</AppModuleComponents>',
      `<AppModuleComponent type="26" id="{${view(number)}}"/></AppModuleComponents>`,
    );
  await fs.writeFile(source, select(1));
  await fs.mkdir(path.join(solutionDir, 'AppModules/x_second'));
  await fs.writeFile(
    path.join(solutionDir, 'AppModules/x_second/AppModule.xml'),
    select(2).replace('x_example', 'x_second').replace('{77777777', '{99999999'),
  );
  const { apps } = await modelDrivenInventory({ solutionRoots: [solutionDir] });
  const shown = apps.map(({ uniqueName, tables }) => [
    uniqueName,
    tables.find(({ name }) => name === 'x_item').views.map(({ name }) => name),
  ]);
  assert.deepEqual(shown.toSorted(), [
    ['x_example', ['First items']],
    ['x_second', ['Second items']],
  ]);
});

/** The fixture without its own unsupported parts: `change(part, edit)` edits a source, `parts()` and `strict()` read the result. */
async function supportedApp(t) {
  const fixture = await modelDrivenFixture(t, { defer: true, stateFile: false });
  const { root, solutionDir } = fixture;
  const files = {
    app: 'AppModules/x_example/AppModule.xml',
    map: 'AppModuleSiteMaps/x_example/AppModuleSiteMap.xml',
    form: 'Entities/x_item/FormXml/main/item.xml',
    grid: 'Entities/x_item/SavedQueries/items.xml',
    child: 'Entities/x_child/SavedQueries/children.xml',
  };
  const change = async (part, from, to) => {
    const file = path.join(solutionDir, files[part]);
    const text = await fs.readFile(file, 'utf8');
    assert.ok(text.includes(from), `${part}: ${from}`);
    await fs.writeFile(file, text.replace(from, to));
  };
  await change('map', '<SubArea Id="external" Url="https://example.invalid/"/>', '');
  await change('form', '<row><cell><control id="unimplemented"/></cell></row>', '');
  await fs.writeFile(
    path.join(root, 'paqvilo.config.yml'),
    JSON.stringify(contosoCatalogue({ port: 0, solutionRoots: ['solution'] })),
  );
  return {
    ...fixture,
    change,
    parts: async () =>
      (await modelDrivenInventory({ solutionRoots: [solutionDir] })).apps[0].unsupported.map(
        ({ kind, table, name, reason }) => [kind, table, name, reason],
      ),
    strict: async () =>
      (
        await hostedCli(['mirage', 'app-inventory', '--site', 'contoso', '--strict'], {
          cwd: root,
          env: environment,
          signal: t.signal,
        })
      ).status,
  };
}
const ABSENT = '<attribute name="x_name"/><attribute name="x_absent"/>';
const NO_COLUMN = 'The view names a column that the sources do not describe.';
const openChildren = (app) => app.change('map', '</Group>', '<SubArea Id="children" Entity="x_child"/></Group>');

test('a lookup view that an app names hides no broken grid view', async (t) => {
  const app = await supportedApp(t);
  const lookup = '88888888-8888-4888-8888-000000000064';
  const grid = await fs.readFile(path.join(app.solutionDir, 'Entities/x_item/SavedQueries/items.xml'), 'utf8');
  await fs.writeFile(
    path.join(app.solutionDir, 'Entities/x_item/SavedQueries/lookup.xml'),
    grid.replace('{items-view}', `{${lookup}}`).replace('<querytype>0', '<querytype>64'),
  );
  await app.change(
    'app',
    '</AppModuleComponents>',
    `<AppModuleComponent type="26" id="{${lookup}}"/></AppModuleComponents>`,
  );
  assert.deepEqual([await app.parts(), await app.strict()], [[], 0]);
  await app.change('grid', '<attribute name="x_name"/>', ABSENT);
  assert.deepEqual(await app.parts(), [['view-column', 'x_item', 'x_item.x_absent', NO_COLUMN]]);
  assert.equal(await app.strict(), 1);
});

test('the broken view of a subgrid counts, also when the site map does not open its table', async (t) => {
  for (const opened of [false, true]) {
    const app = await supportedApp(t);
    if (opened) await openChildren(app);
    assert.deepEqual([await app.parts(), await app.strict()], [[], 0]);
    await app.change('child', '<attribute name="x_name"/>', ABSENT);
    assert.deepEqual(await app.parts(), [['view-column', 'x_child', 'x_child.x_absent', NO_COLUMN]]);
    assert.equal(await app.strict(), 1);
  }
});

test('a broken view that only the view picker of a subgrid offers counts', async (t) => {
  const app = await supportedApp(t);
  const child = await fs.readFile(path.join(app.solutionDir, 'Entities/x_child/SavedQueries/children.xml'), 'utf8');
  await fs.writeFile(
    path.join(app.solutionDir, 'Entities/x_child/SavedQueries/other.xml'),
    child.replace('{children-view}', '{other-view}').replace('<attribute name="x_name"/>', ABSENT),
  );
  assert.deepEqual(await app.parts(), [], 'without a picker nobody reaches it');
  await app.change(
    'form',
    '<RecordsPerPage>',
    '<EnableViewPicker>true</EnableViewPicker><ViewIds>{children-view}</ViewIds><RecordsPerPage>',
  );
  assert.deepEqual(await app.parts(), [], 'the picker does not offer it');
  await app.change('form', '<ViewIds>{children-view}', '<ViewIds>{children-view},{other-view}');
  assert.deepEqual(await app.parts(), [['view-column', 'x_child', 'x_child.x_absent', NO_COLUMN]]);
});

test('a subgrid whose view or table no Solution has is an unsupported part of its form', async (t) => {
  for (const opened of [false, true]) {
    const app = await supportedApp(t);
    if (opened) await openChildren(app);
    await app.change('form', '{children-view}', '{absent-view}');
    assert.deepEqual(await app.parts(), [
      ['form-control', 'x_item', 'Related children', 'The exported subgrid view is unavailable.'],
    ]);
    assert.equal(await app.strict(), 1);
    await app.change('form', '<TargetEntityType>x_child', '<TargetEntityType>x_nowhere');
    assert.deepEqual(await app.parts(), [
      ['form-control', 'x_item', 'Related children', 'The related table metadata is unavailable.'],
    ]);
  }
});

test('a view whose FetchXML cannot be read or is for another table counts, as the running app refuses it', async (t) => {
  const app = await supportedApp(t);
  await app.change(
    'grid',
    '<fetchxml><fetch>',
    '<fetchxml><fetch><entity name="x_child"/></fetch></fetchxml><old><fetch>',
  );
  await app.change('grid', '</fetchxml><layoutxml>', '</old><layoutxml>');
  assert.deepEqual(await app.parts(), [
    ['view', 'x_item', 'Stocked items', 'The saved view does not target this table.'],
  ]);
  await app.change('grid', '<fetch><entity name="x_child"/></fetch>', '&lt;fetch&gt;&lt;entity');
  assert.deepEqual(await app.parts(), [
    ['view', 'x_item', 'Stocked items', 'The FetchXML of this view cannot be read.'],
  ]);
  assert.equal(await app.strict(), 1);
  const { url } = await app.start();
  const query = async (table, view) =>
    (await fetch(`${url}/_apps/api/tables/${table}?query=${encodeURIComponent(JSON.stringify({ view }))}`)).ok;
  assert.deepEqual([await query('x_child', 'children-view'), await query('x_item', 'items-view')], [true, false]);
});

test('a Solution root that is absent or empty is a diagnostic, which fails --strict', async (t) => {
  const { root, solutionDir } = await modelDrivenFixture(t, { defer: true, stateFile: false });
  // Without an unsupported part, only the root can fail the command.
  await edit(path.join(solutionDir, 'AppModuleSiteMaps/x_example/AppModuleSiteMap.xml'), (text) =>
    text.replace(/<SubArea Id="external"[^>]*>/, ''),
  );
  await edit(path.join(solutionDir, 'Entities/x_item/FormXml/main/item.xml'), (text) =>
    text.replace('<row><cell><control id="unimplemented"/></cell></row>', ''),
  );
  await fs.mkdir(path.join(root, 'empty'));
  const inspect = async (...roots) => {
    await fs.writeFile(
      path.join(root, 'paqvilo.config.yml'),
      JSON.stringify(contosoCatalogue({ port: 0, solutionRoots: roots })),
    );
    const { diagnostics } = await modelDrivenInventory({ solutionRoots: roots.map((name) => path.join(root, name)) });
    const run = (...args) =>
      hostedCli(['mirage', 'app-inventory', '--site', 'contoso', ...args], {
        cwd: root,
        env: environment,
        signal: t.signal,
      });
    const strict = await run('--strict');
    return {
      found: diagnostics.map((item) => [item.code, path.basename(item.root ?? '')]),
      status: (await run()).status,
      strict: strict.status,
      text: strict.stdout + strict.stderr,
    };
  };
  const complete = await inspect('solution');
  assert.deepEqual([complete.found, complete.status, complete.strict], [[], 0, 0], complete.text);
  const empty = await inspect('solution', 'empty');
  assert.deepEqual([empty.found, empty.status, empty.strict], [[['SOLUTION_ROOT_EMPTY', 'empty']], 0, 1], empty.text);
  assert.match(empty.text, /WARNING \[SOLUTION_ROOT_EMPTY\]/);
  const absent = await inspect('solution', 'absent');
  assert.deepEqual([absent.found, absent.strict], [[['SOLUTION_ROOT_READ_FAILED', 'absent']], 1], absent.text);
});

test('the command prints the table, filters by app and fails under --strict for an unsupported part', async (t) => {
  const { root } = await modelDrivenFixture(t, { defer: true, stateFile: false });
  await fs.writeFile(
    path.join(root, 'paqvilo.config.yml'),
    JSON.stringify(contosoCatalogue({ port: 0, solutionRoots: ['solution'] })),
  );
  const run = (...args) =>
    hostedCli(['mirage', 'app-inventory', '--site', 'contoso', ...args], {
      cwd: root,
      env: environment,
      signal: t.signal,
    });
  const table = await run();
  assert.equal(table.status, 0, table.stdout + table.stderr);
  assert.match(table.stdout, /^Example workspace \(x_example\)$/m);
  assert.match(table.stdout, /^Not supported locally \(2\)$/m);
  assert.match(table.stdout, /^ {2}form-control {2,}x_item \/ .*unimplemented/m);
  const strict = await run('--strict', '--json');
  assert.equal(strict.status, 1);
  const report = JSON.parse(strict.stdout);
  assert.deepEqual([report.ok, report.command, report.apps.length], [false, 'app-inventory', 1]);
  assert.equal((await run('--app', 'X_Example', '--json')).status, 0);
  const unknown = await run('--app', 'x_exmple', '--json');
  assert.equal(unknown.status, 2 - 1);
  assert.match(JSON.parse(unknown.stdout).error.suggestion, /x_example/);
});
