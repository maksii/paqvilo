// @test-kind contract+security: Setup keeps each settings file's values in that file; a personal value never reaches a shared one.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { SetupStore } from '../lense/setup/store.mjs';
import { targetOf, dataEdits } from '../lense/setup/quick.mjs';
import { startupPresetChoice } from '../mirage/lib/config-keys.mjs';
import { loadProjectConfig } from '../mirage/lib/project-config.mjs';
import { PRIVATE, layeredWorkspace } from './helpers/setup-layers.mjs';

const holdsNothingPrivate = (value, label) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of PRIVATE) assert.ok(!text.includes(secret), `${label} holds ${secret}`);
};
const open = async (directory, options = {}) => {
  const store = new SetupStore({ directory, processEnv: {}, ...options });
  const state = await store.snapshot();
  const save = async (operations, layer = 'shared') =>
    store.save({ layer, revision: (await store.snapshot()).revision, operations });
  return { store, state, save };
};
const set = (target, value) => [
  { op: 'set', path: target, ...(typeof value === 'string' ? { yaml: value } : { value }) },
];

test('the snapshot gives each layer what its own file says', async (t) => {
  const { directory } = await layeredWorkspace(t);
  const { state } = await open(directory);
  const { shared, personal } = state.layers;
  holdsNothingPrivate(shared.values, 'the shared values');
  assert.deepEqual(shared.values.organizations.workshop.portals, ['writers', 'readers']);
  assert.equal(personal.values.organizations.workshop.stateFile, './private-state/workshop.json');
  assert.equal(personal.values.sites.writers.sourceProfile, 'mine');
  assert.deepEqual(personal.values.sites.console.mirage.solutionRoots, ['./solutions/core', './private-solutions']);
  holdsNothingPrivate(
    state.sites.map((site) => site.rowNames.shared),
    'the shared row names',
  );
});

test('a shared save that would copy a personal value is refused and writes nothing', async (t) => {
  const { directory, config } = await layeredWorkspace(t);
  const { save } = await open(directory);
  const before = await fs.readFile(config, 'utf8');
  const merged = [
    // A whole mapping as the merged configuration has it: one port changed, the personal state file with it.
    [
      ['organizations'],
      'workshop:\n  portals: [writers, readers]\n  stateFile: ./private-state/workshop.json\n  localServices:\n    invented-api: { kind: http, baseUrl: http://127.0.0.1:7072 }\n',
    ],
    [
      ['sites', 'writers', 'sourceProfiles'],
      'team: { portal: { branch: main } }\nmine: { portal: { repo: ../private-checkout } }\n',
    ],
    [
      ['sites', 'console', 'mirage', 'solutionRoots'],
      ['./solutions/core', './private-solutions', './solutions/more'],
    ],
  ];
  for (const [target, value] of merged)
    await assert.rejects(
      save(set(target, value)),
      /would copy a value of your personal file paqvilo\.config\.local\.yml/,
    );
  assert.equal(await fs.readFile(config, 'utf8'), before);
});

test('a shared save of the shared value, and a personal save, change only their own file', async (t) => {
  const { directory, config, local } = await layeredWorkspace(t);
  const { state, save } = await open(directory);
  const personalBefore = await fs.readFile(local, 'utf8');
  const organizations = structuredClone(state.layers.shared.values.organizations);
  organizations.workshop.localServices['invented-api'].baseUrl = 'http://127.0.0.1:7072';
  await save(set(['organizations'], organizations));
  // Equal fixed words say nothing about where a value came from.
  await save(set(['sites', 'console', 'mirage', 'runtime'], { kind: 'dataverse-api' }));
  await save(set(['sites', 'console', 'mirage', 'solutionRoots'], ['./solutions/core', './solutions/more']));
  const shared = await fs.readFile(config, 'utf8');
  assert.match(shared, /7072/);
  assert.match(shared, /solutions\/more/);
  assert.match(shared, /# team settings/);
  holdsNothingPrivate(shared, 'the shared file');
  assert.equal(await fs.readFile(local, 'utf8'), personalBefore);
  await save(
    set(['sites', 'console', 'mirage', 'solutionRoots'], ['./private-solutions', './solutions/more']),
    'personal',
  );
  assert.equal(await fs.readFile(config, 'utf8'), shared);
  assert.match(await fs.readFile(local, 'utf8'), /private-solutions/);
});

test('a project file takes nothing from its local file or from the personal file of the catalogue it extends', async (t) => {
  const { directory, local } = await layeredWorkspace(t);
  const project = path.join(directory, 'api.project.yml');
  const overrides = path.join(directory, 'api.project.local.yml');
  const source = 'version: 2\nextends: ./paqvilo.config.yml\nsite: console\n';
  await fs.writeFile(project, source);
  await fs.writeFile(
    overrides,
    'stateFile: ./private-state/api.json\nlocalServices:\n  mine: { kind: http, baseUrl: http://127.0.0.1:7099 }\n',
  );
  const { state, save } = await open(directory, { project });
  holdsNothingPrivate(state.layers.shared.values, 'the project values');
  assert.equal(state.layers.shared.localValues.stateFile, './private-state/api.json');
  await assert.rejects(
    save(set(['localServices'], 'mine: { kind: http, baseUrl: http://127.0.0.1:7099 }\n')),
    /personal file api\.project\.local\.yml/,
  );
  await assert.rejects(
    save(set(['solutions'], ['./solutions/core', './private-solutions'])),
    /personal file paqvilo\.config\.local\.yml/,
  );
  assert.equal(await fs.readFile(project, 'utf8'), source);
  assert.match(await fs.readFile(local, 'utf8'), /private-solutions/);
});

test('a personal folder or module is recognised in every spelling of a list entry', async (t) => {
  for (const entry of ['./private-solutions', '{ path: ./private-solutions }']) {
    const { directory } = await layeredWorkspace(t);
    const project = path.join(directory, 'api.project.yml');
    const source = 'version: 2\nruntime: { kind: dataverse-api }\nsolutions: [./solutions/core]\n';
    await fs.writeFile(project, source);
    await fs.writeFile(
      path.join(directory, 'api.project.local.yml'),
      `solutions: [./solutions/core, ${entry}]\ndataPacks: [./packs/mine.mjs]\n`,
    );
    const { save } = await open(directory, { project });
    const core = { id: 'solution-1', path: './solutions/core' };
    const more = { id: 'solution-3', path: './solutions/more' };
    // The page writes entries with an ID, and a module with its whole path.
    for (const [target, value] of [
      ['solutions', [core, { id: 'solution-2', path: './private-solutions' }, more]],
      ['dataPacks', [{ id: 'mine', module: path.join(directory, 'packs/mine.mjs') }]],
    ])
      await assert.rejects(save(set([target], value)), /personal file api\.project\.local\.yml/, `${target} ${entry}`);
    assert.equal(await fs.readFile(project, 'utf8'), source);
    await save(set(['solutions'], [core, more]));
    assert.match(await fs.readFile(project, 'utf8'), /solutions\/more/);
  }
});

test('a value that the team already shares for every site can be saved on one site', async (t) => {
  const { directory, config } = await layeredWorkspace(t);
  const shared = await fs.readFile(config, 'utf8');
  await fs.writeFile(
    config,
    shared
      .replace('      solutionRoots: [./solutions/core]\n', '')
      .replace('sites:\n', 'defaults:\n  mirage:\n    solutionRoots: [./solutions/core]\nsites:\n'),
  );
  const roots = ['sites', 'console', 'mirage', 'solutionRoots'];
  const { save } = await open(directory);
  await assert.rejects(save(set(roots, ['./solutions/core', './private-solutions'])), /personal file/);
  await save(set(roots, ['./solutions/core', './solutions/team']));
  assert.match(await fs.readFile(config, 'utf8'), /solutions\/team/);
  // The same for a project that extends the catalogue.
  await fs.writeFile(config, shared);
  const project = path.join(directory, 'api.project.yml');
  await fs.writeFile(project, 'version: 2\nextends: ./paqvilo.config.yml\nsite: console\n');
  const { save: saveProject } = await open(directory, { project });
  await saveProject(set(['solutions'], ['./solutions/core', './solutions/team']));
  assert.match(await fs.readFile(project, 'utf8'), /solutions\/team/);
});

// @test-kind contract: clearing the Quick setup selection survives the next project load.
test('a project can clear a startup preset it inherits without changing its catalogue', async (t) => {
  const { directory, config } = await layeredWorkspace(t);
  await fs.mkdir(path.join(directory, 'solutions/core'), { recursive: true });
  await fs.mkdir(path.join(directory, 'private-solutions'));
  const catalogue = (await fs.readFile(config, 'utf8')) + '      preset: starter\n';
  await fs.writeFile(config, catalogue);
  const project = path.join(directory, 'api.project.yml');
  await fs.writeFile(project, 'version: 2\nextends: ./paqvilo.config.yml\nsite: console\n');
  const current = async () => startupPresetChoice({}, { project: await loadProjectConfig(project) }).preset;
  const { store, state, save } = await open(directory, { project });
  assert.equal(await current(), 'starter');
  await save(dataEdits(targetOf(state), { preset: '' }));
  assert.equal(await current(), null);
  assert.equal(targetOf(await store.snapshot()).preset, null);
  assert.equal(await fs.readFile(config, 'utf8'), catalogue);
});
