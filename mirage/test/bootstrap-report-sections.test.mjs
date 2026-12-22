// @test-kind contract: the bootstrap report covers portal and standalone runtimes, lists a finding once and sizes the local data without loading paged rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { bootstrapReport, formatReport, resolveReportInputs } from '../bootstrap-report.mjs';
import { decodeRecordReferences } from '../lib/record-state.mjs';
import { pagedRecordsOf } from '../lib/record-tables.mjs';
import { largestTables, tableSizes } from '../lib/table-sizes.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { boundedCommand } from '../../test/helpers/bounded-command.mjs';
import { buildAssembly } from './clr-assembly-fixture.mjs';

const TOOL = path.join(import.meta.dirname, '../../bin/paqvilo.mjs');
const NAME = 'Invented.WidgetRules';
const TABLE = `<Entity><Name>x_widget</Name><EntityInfo><entity Name="x_widget"><attributes>
<attribute PhysicalName="x_widgetid"><Type>primarykey</Type><Name>x_widgetid</Name><LogicalName>x_widgetid</LogicalName></attribute>
<attribute PhysicalName="x_name"><Type>nvarchar</Type><Name>x_name</Name><LogicalName>x_name</LogicalName><DisplayMask>PrimaryName</DisplayMask></attribute>
</attributes><EntitySetName>x_widgets</EntitySetName></entity></EntityInfo></Entity>`;
const FILES = {
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>InventedReport</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'solution/Entities/x_widget/Entity.xml': TABLE,
  'solution/Dashboards/x_board.xml':
    '<Dashboards><Dashboard><FormId>{77777777-7777-4777-8777-77777777777a}</FormId><LocalizedNames><LocalizedName description="Invented dashboard" languagecode="1033"/></LocalizedNames></Dashboard></Dashboards>',
  [`solution/PluginAssemblies/${NAME}/${NAME}.xml`]: `<PluginAssembly PluginAssemblyId="{d5100000-0000-4000-8000-000000000001}"><Name>${NAME}</Name><Version>1.0.0.0</Version><SourceType>0</SourceType><PluginTypes/></PluginAssembly>`,
  'src/Rules.cs': '// Invented rule',
  'portal/website.yml': 'adx_websiteid: fixture\nadx_name: Invented site',
  'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  'portal/table-permissions/Lost.tablepermission.yml':
    'adx_entitypermissionid: lost\nadx_entityname: Lost\nadx_entitylogicalname: x_widget\nadx_scope: 756150000\nadx_read: true',
};

async function fixture(t) {
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'bootstrap-sections-')));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(FILES)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
  const build = path.join(root, 'builds', `${NAME}.dll`);
  await fs.mkdir(path.dirname(build));
  await fs.writeFile(build, buildAssembly({ name: NAME, typeRefs: ['System.Object'], typeDefs: [] }));
  await fs.utimes(build, new Date(2020, 0, 1), new Date(2020, 0, 1));
  const settings = { pluginAssemblyBuilds: './builds', pluginAssemblySources: './src' };
  const solutions = [{ id: 'core', path: './solution' }];
  const write = async (name, value) => {
    await fs.writeFile(path.join(root, name), JSON.stringify(value));
    return path.join(root, name);
  };
  return {
    root,
    build,
    solution: path.join(root, 'solution'),
    portal: path.join(root, 'portal'),
    standalone: await write('api.project.json', {
      version: 2,
      runtime: { kind: 'dataverse-api' },
      solutions,
      ...settings,
    }),
    portalProject: await write('portal.project.json', {
      version: 2,
      portals: [{ id: 'main', path: './portal' }],
      solutions,
    }),
    catalogue: await write('paqvilo.config.json', {
      sites: {
        contoso: {
          environments: { dev: 'https://contoso.example.invalid' },
          mirage: { runtime: { kind: 'model-driven' }, solutionRoots: ['./solution'], ...settings },
        },
      },
    }),
  };
}
const run = (t, ...args) => boundedCommand(t, process.execPath, [TOOL, 'mirage', 'bootstrap-report', ...args]);
const report = async (options) => bootstrapReport(await resolveReportInputs(options), { noCache: true });
const count = (value, code) => value.diagnostics.filter((item) => item.code === code).length;

test('a finding several stages report is listed once; findings of the bootstrap alone stay', async (t) => {
  const { portalProject } = await fixture(t);
  const result = await report({ project: portalProject });
  assert.equal(count(result, 'SOLUTION_DASHBOARD_INVENTORY'), 1);
  assert.equal(result.summary.diagnostics.SOLUTION_DASHBOARD_INVENTORY, 1);
  assert.equal(result.diagnostics.find((item) => item.code === 'SOLUTION_DASHBOARD_INVENTORY').origin, 'solution');
  const mapping = result.diagnostics.filter((item) => item.code.startsWith('PERMISSION_'));
  assert.ok(mapping.length, 'the permission without a table is reported');
  assert.deepEqual([...new Set(mapping.map((item) => item.origin))], ['bootstrap']);
  const contents = result.diagnostics.map(({ origin: _origin, ...item }) => JSON.stringify(item));
  assert.equal(new Set(contents).size, contents.length);
});

test('a standalone project and catalogue site get a report without portal sections, as text and JSON', async (t) => {
  const { root, standalone, catalogue, build } = await fixture(t);
  for (const selection of [
    ['--project', standalone],
    ['--config', catalogue, '--site', 'contoso'],
  ]) {
    const json = await run(t, ...selection, '--json', '--no-cache');
    assert.equal(json.status, 0, json.stderr);
    const result = JSON.parse(json.stdout);
    assert.deepEqual(
      result.tables.map((table) => table.logicalName),
      ['x_widget'],
    );
    assert.deepEqual(
      result.inputs.layers.map((layer) => layer.solution),
      ['InventedReport'],
    );
    assert.deepEqual(
      result.pluginAssemblies.map((assembly) => assembly.name),
      [NAME],
    );
    const stale = result.diagnostics.find((item) => item.code === 'PLUGIN_ASSEMBLY_BUILD_STALE');
    assert.deepEqual([stale.file, stale.sourceFile], [build, path.join(root, 'src', 'Rules.cs')]);
    for (const section of ['permissions', 'webApi', 'portal', 'pages']) assert.ok(!(section in result), section);
    const text = await run(t, ...selection, '--no-cache');
    assert.equal(text.status, 0, text.stderr);
    for (const expected of ['x_widget', NAME, 'PLUGIN_ASSEMBLY_BUILD_STALE', build])
      assert.ok(text.stdout.includes(expected), `${expected} in ${text.stdout}`);
  }
});

test('a standalone project without Solutions still gets a report', async (t) => {
  const { root } = await fixture(t);
  const file = path.join(root, 'bare.project.json');
  await fs.writeFile(file, JSON.stringify({ version: 2, runtime: { kind: 'dataverse-api' } }));
  const result = await run(t, '--project', file, '--no-cache');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /SOLUTION_SOURCES_NOT_CONFIGURED/);
});

test('a standalone report applies the selected deployment profile', async (t) => {
  const { root } = await fixture(t);
  const settings = (value) => JSON.stringify({ EnvironmentVariables: [{ SchemaName: 'x_Url', Value: value }] });
  await fs.writeFile(path.join(root, 'dev.json'), settings('dev'));
  await fs.writeFile(path.join(root, 'test.json'), settings('test'));
  const project = path.join(root, 'profiles.project.json');
  await fs.writeFile(
    project,
    JSON.stringify({
      version: 2,
      runtime: { kind: 'dataverse-api' },
      solutions: [{ id: 'core', path: './solution' }],
      deploymentProfiles: {
        default: 'dev',
        profiles: { dev: { environmentVariables: './dev.json' }, test: { environmentVariables: './test.json' } },
      },
    }),
  );
  for (const [selected, expected] of [
    [{}, 'dev'],
    [{ 'deployment-profile': 'test' }, 'test'],
  ]) {
    const { inputs } = await report({ project, ...selected });
    assert.equal(inputs.profileSelection.default, expected);
    assert.equal(inputs.profileSelection.counts.environmentVariables, 1);
  }
});

test('a standalone runtime reports the table sizes it started with', async (t) => {
  const { solution } = await fixture(t);
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    solutionRoots: [solution],
    watch: false,
    port: 0,
    dataverse: { enabled: true, port: 0, tls: false, tds: { enabled: false } },
  });
  ownedFixture(t).add(() => sim.close());
  const { tableSizes: sizes } = (await (await fetch(`${sim.url}/_sim/api/status`)).json()).bootstrap;
  assert.ok(sizes.tableCount > 0 && sizes.largest.length <= 20);
  assert.ok(sizes.largest.every((table) => table.rows > 0 && table.approximateBytes > 0 && !table.paged));
  assert.equal(sizes.inMemoryBytes, sizes.approximateBytes);
});

test('table sizes count every row, estimate the bytes of large tables and separate paged tables', () => {
  const rows = (length) => Array.from({ length }, (_, index) => ({ x_widgetid: `row-${index}`, x_name: 'Invented' }));
  const bytes = (items) => items.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0);
  const small = rows(7);
  const large = rows(5000);
  const sizes = tableSizes({ x_small: small, x_large: large, x_empty: [] });
  assert.deepEqual(
    sizes.tables.map((table) => [table.logicalName, table.rows, table.paged]),
    [
      ['x_large', 5000, false],
      ['x_small', 7, false],
    ],
  );
  assert.equal(sizes.rows, 5007);
  assert.equal(sizes.tables[1].approximateBytes, bytes(small));
  assert.ok(Math.abs(sizes.tables[0].approximateBytes / bytes(large) - 1) < 0.05);
  assert.equal(sizes.inMemoryBytes, sizes.approximateBytes);
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`x_table${index}`, rows(index + 1)]));
  const status = largestTables(many);
  assert.deepEqual([status.tableCount, status.largest.length, status.largest[0].rows], [30, 20, 30]);
  assert.ok(!('tables' in status));
});

test('tables that share a page file split its size by their rows', () => {
  const reference = (name, records, bytes) => ({
    path: ['row', name],
    table: { records, files: [{ name: 'shared', prefix: { bytes } }] },
  });
  const { row: tables } = decodeRecordReferences({
    row: { x_first: null, x_second: null },
    recordRefs: [reference('x_first', 300, 4000), reference('x_second', 100, 3600)],
  });
  const sizes = tableSizes(tables);
  assert.deepEqual(
    sizes.tables.map((table) => [table.logicalName, table.rows, table.approximateBytes, table.compressed]),
    [
      ['x_first', 300, 3000, true],
      ['x_second', 100, 1000, true],
    ],
  );
  assert.deepEqual([sizes.approximateBytes, sizes.inMemoryBytes], [4000, 0]);
});

test('the report and the runtime status size the local state; a paged table is counted without opening its pages', async (t) => {
  const { root, portal, solution, portalProject } = await fixture(t);
  const stateFile = path.join(root, 'state.json');
  const pack = {
    id: 'invented-paged',
    name: 'Invented paged rows',
    description: 'Invented',
    matches: () => true,
    presets: () => ({
      paged: {
        name: 'Invented paged rows',
        createOwned({ records }) {
          function* rows() {
            for (let index = 0; index < 3000; index++)
              yield { x_widgetid: `row-${index}`, x_name: `Invented ${index}` };
          }
          return {
            mappings: {
              x_widget: { idColumn: 'x_widgetid', entitySet: 'x_widgets', nameColumn: 'x_name' },
              x_note: { idColumn: 'x_noteid', entitySet: 'x_notes', nameColumn: 'x_name' },
            },
            tables: {
              x_widget: records.table(rows(), { primaryKey: 'x_widgetid' }),
              x_note: Array.from({ length: 12 }, (_, index) => ({ x_noteid: `note-${index}`, x_name: 'Invented' })),
            },
          };
        },
      },
    }),
  };
  const before = await report({ project: portalProject, state: path.join(root, 'absent.json') });
  assert.equal(before.tableSizes.source, 'bootstrap');
  // Assemblies and steps belong to the report of a standalone runtime; a portal report keeps its earlier sections.
  for (const part of [before, before.summary])
    assert.deepEqual(
      Object.keys(part).filter((key) => key.startsWith('plugin')),
      [],
    );
  assert.doesNotMatch(formatReport(before), /^Plug-ins:/m);

  const sim = await createSimulator({
    sourceDir: portal,
    solutionRoots: [solution],
    stateFile,
    watch: false,
    packs: [pack],
    preset: 'paged',
  });
  const running = sim.state().status?.bootstrap ?? sim.status().bootstrap;
  assert.ok(pagedRecordsOf(sim.store.state.tables.x_widget));
  await sim.close();
  const row = (sizes, name) => (sizes.tables ?? sizes.largest).find((table) => table.logicalName === name);
  assert.deepEqual([row(running.tableSizes, 'x_widget').rows, row(running.tableSizes, 'x_widget').paged], [3000, true]);
  assert.equal(row(running.tableSizes, 'x_note').rows, 12);

  // Rows written after the checkpoint are journaled and count too.
  const later = await createSimulator({
    sourceDir: portal,
    solutionRoots: [solution],
    stateFile,
    watch: false,
    packs: [pack],
  });
  ownedFixture(t).add(() => later.close());
  await later.store.transact(
    () => {
      for (const [table, id] of [
        ['x_widget', 'x_widgetid'],
        ['x_note', 'x_noteid'],
      ])
        later.store.insertRow(table, later.store.tableRows(table), { [id]: 'later', x_name: 'Invented later' });
    },
    { incremental: true },
  );
  await later.close();

  // Unreadable page files prove that counting does not open them.
  const pages = `${stateFile}.records`;
  const listing = await fs.readdir(pages, { recursive: true });
  await fs.rename(pages, `${pages}.moved`);
  const sized = await report({ project: portalProject, state: stateFile });
  assert.equal(count(sized, 'STATE_SIZES_UNAVAILABLE'), 0);
  assert.deepEqual([sized.tableSizes.source, sized.tableSizes.stateFile], ['state', stateFile]);
  assert.deepEqual([row(sized.tableSizes, 'x_widget').rows, row(sized.tableSizes, 'x_widget').paged], [3001, true]);
  assert.ok(row(sized.tableSizes, 'x_widget').approximateBytes > 3000);
  assert.equal(row(sized.tableSizes, 'x_note').rows, 13);
  assert.ok(sized.tableSizes.inMemoryBytes < sized.tableSizes.approximateBytes);
  assert.match(formatReport(sized), /x_widget: 3001 rows/);
  await fs.rename(`${pages}.moved`, pages);
  assert.deepEqual((await fs.readdir(pages, { recursive: true })).sort(), listing.sort(), 'the report writes no claim');

  await fs.writeFile(stateFile, '{ not json');
  const broken = await report({ project: portalProject, state: stateFile });
  assert.deepEqual([broken.tableSizes.source, count(broken, 'STATE_SIZES_UNAVAILABLE')], ['bootstrap', 1]);
});
