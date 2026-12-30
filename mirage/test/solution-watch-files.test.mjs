// @test-kind contract: Mirage's own source watcher reports every file its imports read, documented in mirage/docs/bootstrap-and-sources.md
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { solutionSideFileHashes } from '../lib/solution-content-fingerprint.mjs';
import { solutionWatchFilter } from '../lib/solution-roots.mjs';
import { buildSolutionSchema, scanSolutionSources } from '../lib/solution-schema.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const guarded = { timeout: SCENARIO_HANG_GUARD_MS };
const MANIFEST =
  '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>';
const table = (name) =>
  `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><EntitySetName>${name}s</EntitySetName><attributes><attribute PhysicalName="${name}id"><Name>${name}id</Name><LogicalName>${name}id</LogicalName><Type>primarykey</Type></attribute></attributes></entity></EntityInfo></Entity>`;
const CUSTOM_API =
  '<customapi uniquename="x_Echo"><bindingtype>0</bindingtype><isfunction>0</isfunction><name>x_Echo</name></customapi>';
const SOLUTION = { 'Other/Solution.xml': MANIFEST, 'Entities/x_item/Entity.xml': table('x_item') };

async function folder(t, files = {}) {
  const dir = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-watch-files-')));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const write = async (name, text) => {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  };
  for (const [name, text] of Object.entries(files)) await write(name, text);
  return { dir, write };
}
const FILE = { isFile: () => true, isDirectory: () => false };
const FOLDER = { isFile: () => false, isDirectory: () => true };
/** The files below `base` that a watcher would not report: ignored themselves, or in a folder it does not enter. */
const unreported = (ignored, base, names) =>
  names.filter((name) => {
    const parts = name.split('/');
    return parts.some((_, index) =>
      ignored(path.join(base, ...parts.slice(0, index + 1)), index === parts.length - 1 ? FILE : FOLDER),
    );
  });

const CLASSIC = [
  'Entities/x_item/FormXml/main/form.xml',
  'Entities/x_item/Formulas/x_item-total.yaml',
  'Entities/x_item/Formulas/x_item-rollup.xaml',
  'Entities/x_item/RibbonDiff.xml',
  'customapis/x_Echo/customapi.xml',
  'customapis/x_Echo/customapirequestparameters/x_Text/customapirequestparameter.xml',
  'duplicaterules/x_rule/duplicaterule.xml',
  'fxexpressions/x_total/fxexpression.xml',
  'Catalogs/x_events/catalog.xml',
  'Assets/catalogassignments.xml',
  'Workflows/Rule-1.xaml',
  'Workflows/Rule-1.xaml.data.xml',
  'Workflows/Flow-1.json',
  'WebResources/x_main',
  'WebResources/x_main.data.xml',
  'WebResources/x_/notes.txt',
  'WebResources/x_/notes.txt.data.xml',
  'WebResources/x_/page.xsl',
  'PluginAssemblies/Contoso-1/Contoso.dll',
  'PluginAssemblies/Contoso-1/Contoso.dll.data.xml',
  'CanvasApps/x_app.msapp',
  'CanvasApps/x_app.meta.xml',
  'Connectors/x_connector_customcode.csx',
  'Reports/Usage.rdl.data.xml',
  'Roles/Clerk.xml',
];
const YAML_REPOSITORY = [
  'solutions/Core/solutioncomponents.yml',
  'publishers/contoso/publisher.yml',
  'entities/x_item/entity.yml',
  'workflows/rule.xaml',
];

test('every file that the imports read from a Solution is reported', async (t) => {
  for (const [names, manifest, text] of [
    [CLASSIC, 'Other/Solution.xml', MANIFEST],
    [YAML_REPOSITORY, 'solutions/Core/solution.yml', 'SolutionManifest:\n  UniqueName: Core\n'],
  ]) {
    const { dir } = await folder(t, { ...Object.fromEntries(names.map((name) => [name, 'x'])), [manifest]: text });
    const scan = await scanSolutionSources([dir]);
    const ignored = solutionWatchFilter({ roots: [dir], layers: buildSolutionSchema(scan).layers });
    // The lists of the imports themselves, so a folder added to one of them cannot be missing in the watcher.
    const read = [
      ...scan.layers.flatMap((layer) => layer.files.map((file) => path.relative(dir, file.path))),
      ...[...solutionSideFileHashes(scan.layers).values()].flat().map(([name]) => name),
    ].map((name) => name.replaceAll('\\', '/'));
    assert.ok(read.length);
    assert.deepEqual(unreported(ignored, dir, [...new Set([...names, manifest, ...read])]), []);
  }
});

test('what no import reads stays unreported', async (t) => {
  const { dir } = await folder(t, SOLUTION);
  const { layers } = buildSolutionSchema(await scanSolutionSources([dir]));
  const names = [
    'WebResources/x_/source.ts',
    'Controls/x_Contoso.Box/index.ts',
    'Entities/x_item/notes.txt',
    'Entities/obj/x.xml',
    'PluginAssemblies/Contoso-1/Contoso.pdb',
    'Catalogs/x_events/other.xml',
    'Assets/unrelated.xml',
    'node_modules/x/Other/Solution.xml',
    'customizations.xml',
    'README.md',
  ];
  assert.deepEqual(unreported(solutionWatchFilter({ roots: [dir], layers }), dir, names), names);
});

test('a folder without a Solution reports its own files and a Solution added below it', async (t) => {
  const candidates = ['new/Other/Solution.xml', 'new/solutions/Core/solution.yml', 'Other/Solution.xml'];
  for (const [files, reported, others] of [
    [
      {},
      ['solution.xml', 'customizations.xml', 'new/Entities/x_new/Entity.xml', ...candidates],
      ['new/Entities/x_new/notes.txt', 'new/src/a.xml', 'readme.xml', 'new/solutions/a.yml'],
    ],
    [
      { 'export/Entities/x_item/Entity.xml': table('x_item') },
      ['export/Entities/x_item/Entity.xml', 'export/Entities/x_new/Entity.xml', ...candidates],
      ['export/readme.txt', 'export/obj/Entities/x_item/Entity.xml'],
    ],
  ]) {
    const { dir } = await folder(t, files);
    const { layers } = buildSolutionSchema(await scanSolutionSources([dir]));
    const ignored = solutionWatchFilter({ roots: [dir], layers });
    assert.deepEqual(unreported(ignored, dir, reported), []);
    assert.deepEqual(unreported(ignored, dir, others), others);
  }
  // A folder that already holds a Solution one level below reports another one in either format.
  const { dir } = await folder(t, { 'first/Other/Solution.xml': MANIFEST });
  const { layers } = buildSolutionSchema(await scanSolutionSources([dir]));
  assert.deepEqual(unreported(solutionWatchFilter({ roots: [dir], layers }), dir, candidates), []);
});

test('below the portal source, folders named like a build folder and the portal languages are reported', () => {
  const portal = path.resolve('/contoso/portal');
  const ignored = solutionWatchFilter({ sourceDir: portal });
  assert.deepEqual(
    unreported(ignored, portal, [
      'web-pages/bin/Bin.webpage.yml',
      'web-pages/obj/content-pages/Obj.en-US.webpage.copy.html',
      '.portalconfig/en-US.portallanguage.yml',
      '.portalconfig/portallanguage.yml',
    ]),
    [],
  );
  const others = [
    'node_modules/x/package.json',
    'plugins/bin/Debug/Contoso.dll',
    '.portalconfig/contoso-manifest.yml',
    '.git/HEAD',
  ];
  assert.deepEqual(unreported(ignored, portal, others), others);
});

/** Writes the file until `check` holds: the platform can drop a change made just after a watch starts. */
async function writeUntil(t, write, check) {
  for (let count = 0; !t.signal.aborted && !check(); count++) {
    if (count % 40 === 0) await write(count / 40);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

for (const kind of ['power-pages', 'dataverse-api'])
  test(`a ${kind} runtime reads a Solution added below an empty root, then its new custom API`, guarded, async (t) => {
    const { dir, write } = await folder(t, {
      'portal/website.yml': 'adx_websiteid: contoso\nadx_name: Contoso\n',
      'portal/web-pages/bin/Home.webpage.yml':
        'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_copy: one\n',
    });
    await fs.mkdir(path.join(dir, 'solutions'));
    const app = await createSimulator({
      ...(kind === 'power-pages' ? { sourceDir: path.join(dir, 'portal') } : { runtime: { kind } }),
      projectRoot: dir,
      solutionRoots: [path.join(dir, 'solutions')],
      port: 0,
      watch: true,
    });
    ownedFixture(t).add(() => app.close());
    await writeUntil(
      t,
      async (count) => {
        for (const [name, text] of Object.entries(SOLUTION))
          await write(`solutions/contoso/${name}`, `${text}<!-- ${count} -->`);
      },
      () => app.store.state.mappings.x_item,
    );
    // That reload ends with the watcher of the new layer.
    await app.reload();
    await writeUntil(
      t,
      (count) => write('solutions/contoso/customapis/x_Echo/customapi.xml', `${CUSTOM_API}<!-- ${count} -->`),
      () => app.store.state.tables.customapi?.some((row) => row.uniquename === 'x_Echo'),
    );
    if (kind !== 'power-pages') return;
    await writeUntil(
      t,
      (count) =>
        write(
          'portal/web-pages/bin/Home.webpage.yml',
          `# ${count}\nadx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_copy: two\n`,
        ),
      () => app.portal.pages[0].html === 'two',
    );
  });
