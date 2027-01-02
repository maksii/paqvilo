// @test-kind contract: a command with an output path never writes over a file that configures the site or that it reads (docs/cli.md)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { contosoCatalogue, smallPortal } from '../../test/helpers/small-portal.mjs';

const CATALOGUE = 'paqvilo.config.yml';
const PROFILE = 'settings/dev.json';
const SITE = ['--config', CATALOGUE, '--site', 'contoso'];
const FILES = {
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Sample</UniqueName></SolutionManifest></ImportExportXml>',
  [PROFILE]: { EnvironmentVariables: [] },
  'fix.yml': 'corrections: []\n',
  'data/places.json': { mappings: { x_town: { entitySet: 'x_towns', idColumn: 'x_townid' } }, tables: { x_town: [] } },
  'pack.mjs':
    "export default { id: 'sample', name: 'Sample', description: 'Sample rows', matches: () => false, presets: () => ({}), dataset: () => ({ mappings: {}, tables: {} }) };\n",
  'out/summary.json': { EnvironmentVariables: [] },
  'out/matrix.json': { version: 1, defaultPortal: 'contoso', portals: [{ id: 'contoso', sourceDir: '../portal' }] },
  'native.json': {
    version: 1,
    defaultReference: 'dev',
    references: [{ id: 'dev', origin: 'https://contoso.example.invalid' }],
    runtime: { kind: 'model-driven' },
    solutionRoots: ['solution'],
    modelDriven: { targets: [{ reference: 'dev', startPath: '/main.aspx' }] },
  },
  'map.json': { version: 1, resources: [] },
  // The personal files that a developer keeps beside a configuration.
  'paqvilo.config.local.yml': 'defaultSite: contoso\n',
  '.env': 'PAQVILO_SITE=contoso\n',
  'project.json': {
    version: 2,
    portals: [{ id: 'contoso', sourceDir: 'portal' }],
    solutions: [{ id: 'sample', root: 'solution' }],
  },
  'project.local.json': { lcid: 1033 },
  'key.pem': 'invented',
};

function siteOf(t) {
  const catalogue = (profile) =>
    contosoCatalogue({
      port: 0,
      solutionRoots: ['solution'],
      corrections: ['fix.yml'],
      dataPacks: ['./pack.mjs'],
      implicitGrant: { signingKeys: [{ privateKeyFile: 'key.pem' }] },
      hostedData: { places: { file: 'data/places.json', tables: { x_town: { columns: ['x_name'] } } } },
      deploymentProfiles: { default: 'dev', profiles: { dev: { environmentVariables: profile } } },
    });
  const site = smallPortal(t, { catalogue: catalogue(PROFILE) });
  for (const [name, content] of Object.entries(FILES)) site.write(name, content);
  site.write('swept.yml', catalogue('out/summary.json'));
  site.write('local-resources.json', catalogue(PROFILE));
  return site;
}

/** Runs the command with `input` as its output; the input keeps its bytes, and the refusal names its path. */
async function assertRefused(site, input, args, output = input) {
  const before = fs.readFileSync(site.file(input), 'utf8');
  const { status, stdout, stderr } = await site.hosted(...args);
  assert.equal(fs.readFileSync(site.file(input), 'utf8'), before, args.join(' '));
  assert.notEqual(status, 0, args.join(' '));
  const said = (stdout + stderr).replaceAll('\\\\', '\\');
  assert.ok(said.includes(`The output ${site.file(output)} would replace`), `${args.join(' ')}: ${said}`);
}

test('a report or a rendered page never replaces a file that configures the site', async (t) => {
  const site = siteOf(t);
  await assertRefused(site, PROFILE, ['mirage', 'corrections', ...SITE, '--report', PROFILE]);
  for (const input of [PROFILE, 'fix.yml']) {
    await assertRefused(site, input, ['mirage', 'bootstrap-report', ...SITE, '--output', input]);
    await assertRefused(site, input, ['mirage', 'liquid-inventory', ...SITE, '--out', input]);
  }
  for (const input of [PROFILE, 'fix.yml', 'data/places.json', 'pack.mjs'])
    await assertRefused(site, input, ['mirage', 'render', ...SITE, '--path', '/', '--output', input]);
  fs.symlinkSync(site.file(PROFILE), site.file('link.md'));
  await assertRefused(site, PROFILE, ['mirage', 'corrections', ...SITE, '--report', 'link.md'], 'link.md');
});

test('init --force replaces an earlier project file and nothing else of the site', async (t) => {
  const site = siteOf(t);
  for (const input of [CATALOGUE, PROFILE, 'fix.yml', 'paqvilo.config.local.yml'])
    await assertRefused(site, input, ['mirage', 'init', ...SITE, '--force', '--out', input]);
  const page = 'portal/website.yml';
  const before = fs.readFileSync(site.file(page), 'utf8');
  assert.notEqual((await site.hosted('mirage', 'init', ...SITE, '--force', '--out', page)).status, 0);
  assert.equal(fs.readFileSync(site.file(page), 'utf8'), before);
  for (const force of [[], ['--force']]) {
    const { status, stderr } = await site.hosted('mirage', 'init', ...SITE, ...force, '--out', 'contoso.project.yml');
    assert.equal(status, 0, stderr);
  }
});

test('an output folder is refused when a fixed name in it is a file that the command reads', async (t) => {
  const site = siteOf(t);
  await assertRefused(site, 'out/summary.json', [
    ...['mirage', 'render-sweep', '--config', 'swept.yml', '--site', 'contoso', '--out', 'out'],
  ]);
  await assertRefused(site, 'out/matrix.json', [
    ...['mirage', 'portal-matrix', '--project', 'out/matrix.json', '--only', 'import', '--out', 'out'],
  ]);
  await assertRefused(site, 'local-resources.json', [
    ...['mirage', 'local-resources', 'fetch', 'https://cdn.example.invalid/a.js'],
    ...['--config', 'local-resources.json', '--site', 'contoso', '--out', '.'],
  ]);
});

test('a data command never writes its state over a dataset file or another file of the site', async (t) => {
  const site = siteOf(t);
  const dataset = 'data/places.json';
  for (const action of [['scaffold'], ['generate', '--pack', 'sample']]) {
    const data = ['mirage', 'data', ...action, ...SITE];
    await assertRefused(site, dataset, [...data, '--state', 'state.json', '--out', dataset]);
    await assertRefused(site, dataset, [...data, '--state', dataset]);
  }
  // Without --site and --config the command reads the catalogue of the folder.
  await assertRefused(site, dataset, ['mirage', 'data', 'scaffold', '--state', dataset]);
});

test('a state file is never a file of the configuration: no run writes over it and no reset deletes it', async (t) => {
  const site = siteOf(t);
  site.write('own-project.json', {
    ...FILES['project.json'],
    portals: [{ id: 'contoso', sourceDir: 'portal', corrections: 'fix.yml' }],
    deploymentProfiles: { default: 'dev', profiles: { dev: { environmentVariables: PROFILE } } },
  });
  for (const [selection, inputs] of [
    [SITE, ['data/places.json', PROFILE]],
    [
      ['--project', 'own-project.json'],
      ['fix.yml', PROFILE],
    ],
  ])
    for (const input of inputs)
      for (const command of [['reset'], ['render', '--path', '/'], ['serve', '--port', '0']])
        await assertRefused(site, input, ['mirage', ...command, ...selection, '--state', input]);
});

test('a file that only the linked project names is kept too', async (t) => {
  const site = siteOf(t);
  const OWN = { profile: 'project/dev.json', fix: 'project/fix.yml', pack: 'project/pack.mjs' };
  site.write(OWN.profile, FILES[PROFILE]);
  site.write(OWN.fix, FILES['fix.yml']);
  site.write(OWN.pack, FILES['pack.mjs']);
  site.write('linked.json', {
    version: 2,
    portals: [{ id: 'contoso', sourceDir: 'portal', corrections: 'project/fix.yml' }],
    dataPacks: ['./project/pack.mjs'],
    deploymentProfiles: { default: 'dev', profiles: { dev: { environmentVariables: OWN.profile } } },
  });
  site.write(CATALOGUE, contosoCatalogue({ port: 0, project: 'linked.json' }));
  for (const input of Object.values(OWN)) {
    await assertRefused(site, input, ['mirage', 'render', ...SITE, '--path', '/', '--output', input]);
    await assertRefused(site, input, ['mirage', 'data', 'scaffold', ...SITE, '--state', 'state.json', '--out', input]);
    // init writes no module.
    if (input !== OWN.pack) await assertRefused(site, input, ['mirage', 'init', ...SITE, '--force', '--out', input]);
  }
  // A project that nobody can start is what init --force repairs.
  site.write('linked.json', { version: 2, portals: 'none' });
  const { status, stderr } = await site.hosted('mirage', 'init', ...SITE, '--force');
  assert.equal(status, 0, stderr);
});

test('the report of a model-driven session never replaces its project or resource map', async (t) => {
  const site = siteOf(t);
  const dev = ['lense', 'model-driven', 'dev', '--project', 'native.json', '--resource-map', 'map.json'];
  for (const input of ['native.json', 'map.json']) await assertRefused(site, input, [...dev, '--output', input]);
});

test('init --force leaves a file alone that is no Mirage project, and repairs the project file of the site', async (t) => {
  const site = siteOf(t);
  const unrelated = {
    'notes.json': { name: 'notes', version: '1.0.0' },
    'notes.yml': 'name: notes\n',
    'notes.yaml': 'not: [closed\n',
    // The report of a suite also has a version and a runtime.
    'report.json': { version: 1, runtime: { owned: true }, scenarios: [] },
  };
  for (const [name, content] of Object.entries(unrelated)) {
    site.write(name, content);
    await assertRefused(site, name, ['mirage', 'init', ...SITE, '--force', '--out', name]);
  }
  const own = '.paqvilo/mirage/contoso.project.yml';
  site.write(own, 'not: [closed\n');
  const { status, stderr } = await site.hosted('mirage', 'init', ...SITE, '--force');
  assert.equal(status, 0, stderr);
  assert.match(fs.readFileSync(site.file(own), 'utf8'), /^portals:/m);
});

test('the personal files beside a configuration and the key files that it names are kept', async (t) => {
  const site = siteOf(t);
  const project = ['--project', 'project.json'];
  const outputs = [
    [['render', '--path', '/'], '--output'],
    [['bootstrap-report'], '--output'],
  ];
  for (const [[command, ...rest], option] of outputs) {
    for (const input of ['paqvilo.config.local.yml', '.env', 'key.pem'])
      if (input !== 'key.pem' || command === 'render')
        await assertRefused(site, input, ['mirage', command, ...SITE, ...rest, option, input]);
    await assertRefused(site, 'project.local.json', [
      ...['mirage', command, ...project, ...rest, option, 'project.local.json'],
    ]);
  }
  for (const input of ['paqvilo.config.local.yml', '.env'])
    await assertRefused(site, input, ['mirage', 'liquid-inventory', ...SITE, '--out', input]);
  // A fixed name in an output folder can be a link to one.
  fs.mkdirSync(site.file('linked'));
  fs.linkSync(site.file('project.local.json'), site.file('linked/matrix.json'));
  fs.linkSync(site.file('project.local.json'), site.file('linked/summary.json'));
  for (const [command, file] of [
    [['portal-matrix', '--only', 'import'], 'linked/matrix.json'],
    [['render-sweep'], 'linked/summary.json'],
  ])
    await assertRefused(site, file, ['mirage', ...command, ...project, '--out', 'linked']);
});

const MATRIX = { version: 1, scenarios: [{ id: 'one', steps: [{ goto: '/' }] }] };
const PLAN = { version: 1, scenarios: [{ id: 'home', kind: 'api-status', identity: 'anonymous', path: '/' }] };
const MIRAGE_CAPTURE = ['mirage', 'baseline-suite', 'capture', '--side', 'mirage', '--matrix', 'suite.json'];
const PARITY = ['mirage', 'parity-suite', '--no-core', '--origin', 'https://contoso.example.invalid'];

test('the suites refuse a folder whose report is a file that the catalogue site names', async (t) => {
  const site = siteOf(t);
  site.write('suite.json', MATRIX);
  site.write('plan.json', PLAN);
  for (const [input, command] of [
    ['out/run-mirage.json', MIRAGE_CAPTURE],
    ['out/report.json', [...PARITY, '--scenarios', 'plan.json']],
  ]) {
    site.write(input, FILES[PROFILE]);
    site.write(
      'suites.yml',
      contosoCatalogue({
        port: 0,
        solutionRoots: ['solution'],
        deploymentProfiles: { default: 'dev', profiles: { dev: { environmentVariables: input } } },
      }),
    );
    await assertRefused(site, input, [...command, '--config', 'suites.yml', '--site', 'contoso', '--out', 'out']);
  }
});

test('a parity run keeps the contracts that its plan names, and a new summary never replaces the report', async (t) => {
  const site = siteOf(t);
  const contracts = 'out/scenarios/read/reference-parity.json';
  site.write(contracts, [{ id: 'home', path: '/' }]);
  const read = { id: 'read', kind: 'reference-contracts', identity: 'signed-in', plan: site.file(contracts) };
  site.write('plan.json', { version: 1, scenarios: [read] });
  await assertRefused(site, contracts, [
    ...[...PARITY, '--scenarios', 'plan.json', '--source', 'portal', '--out', 'out'],
  ]);
  const report = { label: 'x', fingerprints: {}, totals: {}, scenarios: [] };
  site.write('saved/summary.md', report);
  site.write('plan.json', PLAN);
  const reclassify = ['mirage', 'parity-suite', '--no-core', '--reclassify'];
  await assertRefused(site, 'saved/summary.md', [...reclassify, 'saved/summary.md', '--scenarios', 'plan.json']);
  site.write('saved/report.json', report);
  site.write('saved/summary.md', PLAN);
  await assertRefused(site, 'saved/summary.md', [
    ...[...reclassify, 'saved/report.json', '--scenarios', 'saved/summary.md'],
  ]);
});

test('an output never replaces a file of the sources, and the state folder below a source stays usable', async (t) => {
  const site = siteOf(t);
  const flow = 'solution/Workflows/flow.json';
  site.write(flow, { properties: {}, tables: {} });
  site.write('solution/matrix.json', {});
  site.write('portal/run-mirage.json', {});
  site.write('portal/report.json', {});
  site.write('suite.json', MATRIX);
  site.write('plan.json', PLAN);
  const matrix = ['mirage', 'portal-matrix', '--project', 'project.json', '--only', 'import', '--out'];
  for (const [input, args] of [
    [flow, ['mirage', 'data', 'scaffold', ...SITE, '--state', 'state.json', '--out', flow]],
    ['solution/matrix.json', [...matrix, 'solution']],
    ['portal/run-mirage.json', [...MIRAGE_CAPTURE, '--source', 'portal', '--out', 'portal']],
    ['portal/report.json', [...PARITY, '--scenarios', 'plan.json', '--source', 'portal', '--out', 'portal']],
  ])
    await assertRefused(site, input, args);
  const { status, stderr } = await site.hosted(...matrix, 'portal/.paqvilo/matrix');
  assert.equal(status, 0, stderr);
});

test('a provisioning plan never replaces an XML file that its manifest names', async (t) => {
  const site = siteOf(t);
  const component = { table: 'exmp_item', solution: 'ExampleSchema' };
  site.write('manifest.json', {
    schemaVersion: 1,
    publisher: {
      ...{ uniqueName: 'ExamplePublisher', friendlyName: 'Example Publisher' },
      ...{ prefix: 'exmp', optionValuePrefix: 12345 },
    },
    solutions: [{ uniqueName: 'ExampleSchema', friendlyName: 'Example Schema', version: '1.0.0.0' }],
    tables: [
      {
        ...{ name: 'exmp_item', entitySetName: 'exmp_items', label: 'Item', pluralLabel: 'Items' },
        ...{ ownership: 'organization', solution: 'ExampleSchema', columns: [] },
        primaryName: { name: 'exmp_name', label: 'Name', maxLength: 160 },
      },
    ],
    forms: [{ ...component, id: 'fa140000-0000-4000-8000-000000000001', name: 'Item', formXmlFile: 'xml/form.xml' }],
    views: [
      {
        ...{ ...component, id: 'fa140000-0000-4000-8000-000000000002', name: 'Items' },
        ...{ fetchXmlFile: 'xml/fetch.xml', layoutXmlFile: 'xml/layout.xml' },
      },
    ],
  });
  for (const name of ['form', 'fetch']) site.write(`xml/${name}.xml`, `<${name}/>`);
  site.write('xml/layout.xml', '<grid/>');
  const plan = ['dataverse', 'plan', '--manifest', 'manifest.json', '--out'];
  for (const input of ['xml/form.xml', 'xml/fetch.xml', 'xml/layout.xml'])
    await assertRefused(site, input, [...plan, input]);
  for (let run = 0; run < 2; run++) {
    const { status, stdout, stderr } = await site.hosted(...plan, 'plan.json');
    assert.equal(status, 0, stdout + stderr);
  }
});

test('a loaded project is not read again for the files that it names, and its extended catalogue is kept', async (t) => {
  const site = siteOf(t);
  const mirage = { runtime: { kind: 'dataverse-api' }, solutionRoots: ['solution'], corrections: ['fix.yml'] };
  site.write('organization.yml', contosoCatalogue(mirage));
  const file = site.write('api.json', { version: 2, extends: 'organization.yml', site: 'contoso' });
  const { loadProjectConfig } = await import('../lib/project-config.mjs');
  const { siteInputFiles } = await import('../lib/site-input-files.mjs');
  const project = await loadProjectConfig(file);
  const read = t.mock.method(fs.promises, 'readFile');
  const own = await siteInputFiles(project);
  const linked = await siteInputFiles({ project: file }, project);
  assert.equal(read.mock.callCount(), 0);
  // A site that only names the project: its file is read, once.
  const named = await siteInputFiles({ project: file }, { project: file });
  assert.equal(read.mock.calls.filter(({ arguments: [name] }) => name === file).length, 1);
  for (const files of [own, linked, named])
    for (const name of ['api.json', 'organization.yml', 'fix.yml']) assert.ok(files.includes(site.file(name)), name);
  await assertRefused(site, 'organization.yml', [
    ...['mirage', 'bootstrap-report', '--project', 'api.json', '--output', 'organization.yml'],
  ]);
});
