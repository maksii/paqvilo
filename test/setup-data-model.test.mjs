// @test-kind contract: Setup shows the data model of each website, writes its declaration and names the defaults that follow it
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { watchConfiguration } from '../mirage/lib/configuration-watch.mjs';
import { exportCandidates } from '../lense/setup/preview.mjs';
import {
  chosenDataModel,
  createDocument,
  dataModelField,
  filesEdits,
  quickView,
  siteFactsNote,
  targetOf,
} from '../lense/setup/quick.mjs';
import { SetupStore } from '../lense/setup/store.mjs';

const esc = (value) => String(value ?? '').replace(/[&<>"]/g, (character) => `&#${character.codePointAt(0)};`);
const PARTS = { website: true };
const selectsOf = (model) => Object.values(model.selects).map(({ value, observed }) => [value, observed]);

async function fixture(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'setup-model-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  for (const [name, prefix] of [
    ['classic', 'adx_'],
    ['modern', 'adx_'],
    ['recorded', 'mspp_'],
  ]) {
    await fs.mkdir(path.join(directory, name, 'web-pages'), { recursive: true });
    await fs.writeFile(
      path.join(directory, name, 'website.yml'),
      `${prefix}websiteid: ${name}\n${prefix}name: ${name}\n`,
    );
  }
  return directory;
}

test('a new configuration declares the data model chosen for each website', async (t) => {
  const directory = await fixture(t);
  const candidates = await exportCandidates({ directory });
  const form = new FormData();
  form.set('data-model:classic', 'standard');
  form.set('data-model:modern', 'enhanced');
  form.set('data-model:recorded', '');
  const options = { parts: PARTS, name: 'sample', candidates, dataModelOf: chosenDataModel(form) };
  const catalogue = createDocument(options);
  assert.deepEqual(
    Object.fromEntries(Object.entries(catalogue.sites).map(([id, { mirage }]) => [id, mirage.dataModel])),
    { classic: 'standard', modern: 'enhanced', recorded: undefined },
  );
  const project = createDocument({ ...options, project: true });
  assert.deepEqual(project.portals.map(({ id, dataModel }) => [id, dataModel]).sort(), [
    ['classic', 'standard'],
    ['modern', 'enhanced'],
    ['recorded', undefined],
  ]);
  const single = new FormData();
  single.set('data-model', 'enhanced');
  const typed = createDocument({
    parts: PARTS,
    name: 'one',
    project: true,
    websitePath: 'modern',
    dataModelOf: chosenDataModel(single),
  });
  assert.equal(typed.portals[0].dataModel, 'enhanced');

  // The page reads what was written, for each kind of file.
  for (const [document, file] of [
    [catalogue, undefined],
    [project, 'mirage.project.yml'],
  ]) {
    const store = new SetupStore({ directory, project: file, processEnv: {} });
    await fs.writeFile(store.file, YAML.stringify(document));
    const { sites } = await store.snapshot();
    const model = (id) => sites.find((site) => site.id === id).dataModel;
    assert.deepEqual([model('classic').value, model('classic').source], ['standard', 'configured']);
    assert.deepEqual(selectsOf(model('classic')), [
      ['content', null],
      ['utf8', null],
    ]);
    assert.deepEqual([model('modern').value, model('modern').source], ['enhanced', 'configured']);
    assert.deepEqual(selectsOf(model('modern')), [
      ['none', null],
      ['source', null],
    ]);
    assert.deepEqual([model('recorded').value, model('recorded').source], ['enhanced', 'export']);
  }
});

test('the files step shows the data model in force, and a change writes or removes the declaration', async (t) => {
  const directory = await fixture(t);
  const store = new SetupStore({ directory, processEnv: {} });
  const mirage = { runtime: { kind: 'power-pages' }, observed: { webFileMimeCharset: 'source' } };
  await fs.writeFile(store.file, YAML.stringify({ sites: { one: { source: 'modern', mirage } } }));
  let state = await store.snapshot();
  let target = targetOf(state, 'one');
  assert.deepEqual([target.dataModel.value, target.dataModel.source], ['standard', 'default']);
  assert.deepEqual(target.dataModel.selects, {}, 'an assumed model selects nothing');
  assert.deepEqual(target.dataModel.defaults, {
    webFileLastModified: { value: 'none', observed: null },
    webFileMimeCharset: { value: 'source', observed: 'source' },
  });
  const view = (editing) => quickView({ state, esc, target, session: null, quick: { candidates: undefined }, editing });
  assert.match(view('none'), /standard data model \(not declared\)/);
  assert.match(view('files'), /name="data-model"[^>]*>.*>Not declared</);
  assert.match(view('files'), /Not declared: the tables are read as standard, and the general defaults apply\./);

  const choose = async (dataModel) => {
    const operations = filesEdits(target, { website: target.source, solutions: [], dataModel });
    if (operations.length) await store.save({ revision: state.revision, layer: 'shared', operations });
    state = await store.snapshot();
    target = targetOf(state, 'one');
    return [operations.length, YAML.parse(await fs.readFile(store.file, 'utf8')).sites.one.mirage.dataModel];
  };
  assert.deepEqual(await choose(''), [0, undefined], 'no choice writes nothing');
  assert.deepEqual(await choose('enhanced'), [1, 'enhanced']);
  assert.match(view('files'), /<option value="enhanced" selected>/);
  assert.deepEqual(await choose('enhanced'), [0, 'enhanced']);
  assert.deepEqual(await choose(''), [1, undefined]);
});

test('an export that records its data model leaves nothing to choose', () => {
  const html = dataModelField(esc, 'model', { current: { value: 'enhanced', source: 'export' } });
  assert.doesNotMatch(html, /<select/);
  assert.match(html, /enhanced, as the export records it/);
});

test('the page shows the observed settings of each deployment profile and those a start uses', async (t) => {
  const directory = await fixture(t);
  await fs.writeFile(path.join(directory, 'dev.json'), '{}');
  const site = {
    source: 'classic',
    mirage: {
      dataModel: 'standard',
      deploymentProfiles: { default: 'dev', profiles: { dev: { pages: 'dev.json' }, test: { pages: 'dev.json' } } },
      observed: { webFileLastModified: 'content', profiles: { dev: { webFileLastModified: 'none' } } },
    },
  };
  const store = new SetupStore({ directory, processEnv: {} });
  await fs.writeFile(store.file, YAML.stringify({ sites: { classic: site } }));
  const [shown] = (await store.snapshot()).sites;
  // The general default, then the one of the data model, then the site, then its profile.
  assert.deepEqual(shown.dataModel.selects.webFileLastModified, { value: 'content', observed: 'none' });
  assert.deepEqual(shown.observedProfiles, {
    profile: 'dev',
    text: 'dev (active): webFileLastModified none',
    changes: ['dev'],
  });

  site.mirage.observed.profiles = { tset: { webFileLastModified: 'none' } };
  await fs.writeFile(store.file, YAML.stringify({ sites: { classic: site } }));
  const { findings } = await store.snapshot();
  assert.match(JSON.stringify(findings), /unknown deployment profile 'tset'/);
});

test('a profile whose values act as the site does without them is no change', async (t) => {
  const directory = await fixture(t);
  const profiles = {
    search: { searchPage: 'keyword' },
    summary: { searchPage: 'summary' },
    delay: { recordFilterDelaySeconds: 300 },
    sign: { loginPath: '/SignIn' },
  };
  const changes = async (facts) => {
    const mirage = {
      ...facts,
      deploymentProfiles: { profiles: Object.fromEntries(Object.keys(profiles).map((id) => [id, {}])) },
      observed: { profiles },
    };
    const store = new SetupStore({ directory, processEnv: {} });
    await fs.writeFile(store.file, YAML.stringify({ sites: { classic: { source: 'classic', mirage } } }));
    return (await store.snapshot()).sites[0].observedProfiles.changes;
  };
  assert.deepEqual(await changes({ dataModel: 'standard', authorizationModel: 'standard' }), ['summary']);
  // With enhanced authorization the delay acts.
  assert.deepEqual(await changes({ dataModel: 'standard', authorizationModel: 'enhanced' }), ['summary', 'delay']);
  // The inferred default follows an assumed data model too.
  assert.deepEqual(await changes({ authorizationModel: 'standard' }), ['summary']);
});

test('Setup counts only headers that change an answer when it can read the website', async (t) => {
  const directory = await fixture(t);
  const store = new SetupStore({ directory, processEnv: {} });
  const mirage = {
    deploymentProfiles: { default: 'dev', profiles: { dev: {}, qa: { extends: 'dev' } } },
    observed: {
      profiles: {
        dev: { headers: { page: { 'x-frame-options': 'SAMEORIGIN' } } },
        qa: { headers: { page: { 'x-test': 'qa' } } },
      },
    },
  };
  const changes = async (source) => {
    await fs.writeFile(store.file, YAML.stringify({ sites: { one: { source, mirage } } }));
    return (await store.snapshot()).sites[0].observedProfiles.changes;
  };
  assert.deepEqual(await changes('classic'), ['qa']);
  assert.deepEqual(await changes('missing'), ['dev', 'qa']);
});

test('the page shows the inferred authorization model and Bootstrap version and warns about a contradicted one', async (t) => {
  const directory = await fixture(t);
  await fs.writeFile(
    path.join(directory, 'classic', 'sitesetting.yml'),
    YAML.stringify([{ adx_sitesettingid: 'one', adx_name: 'Site/BootstrapV5Enabled', adx_value: 'true' }]),
  );
  const mirage = { dataModel: 'standard', bootstrapVersion: 3 };
  const environments = { dev: 'https://portal.example.com' };
  const store = new SetupStore({ directory, processEnv: {} });
  await fs.writeFile(store.file, YAML.stringify({ sites: { one: { source: 'classic', environments, mirage } } }));
  const state = await store.snapshot();
  const target = targetOf(state, 'one');
  assert.deepEqual(target.facts, {
    authorizationModel: { value: 'standard', source: 'default' },
    bootstrapVersion: { value: 5, source: 'export' },
  });
  assert.equal(state.ready, true, 'a contradicted declaration changes nothing, so it blocks nothing');
  const view = (editing) => quickView({ state, esc, target, session: null, quick: { candidates: undefined }, editing });
  assert.match(
    view('files'),
    /Authorization model: standard \(not recorded.*?\)\. Bootstrap version: 5 \(from the export\)/,
  );
  for (const editing of ['none', 'files'])
    assert.match(view(editing), /data-ignored-fact>The export has the site setting Site\/BootstrapV5Enabled/);
});

test('a data model that the linked project declares is shown with its file, and not asked for again', async (t) => {
  const directory = await fixture(t);
  const portals = [
    { id: 'first', path: 'modern' },
    { id: 'second', path: 'classic', dataModel: 'standard' },
  ];
  await fs.writeFile(path.join(directory, 'mirage.yml'), YAML.stringify({ version: 2, portals, solutions: [] }));
  const mirage = { project: 'mirage.yml', observed: { webFileMimeCharset: 'source' } };
  const store = new SetupStore({ directory, processEnv: {} });
  await fs.writeFile(store.file, YAML.stringify({ sites: { one: { source: 'classic', mirage } } }));
  const { dataModel } = (await store.snapshot()).sites[0];
  assert.deepEqual([dataModel.value, dataModel.source, dataModel.declaredIn], ['standard', 'configured', 'mirage.yml']);
  assert.deepEqual(selectsOf(dataModel), [
    ['content', null],
    ['utf8', 'source'],
  ]);
  const html = dataModelField(esc, 'model', { current: dataModel });
  assert.doesNotMatch(html, /<select/);
  assert.match(html, /mirage\.yml/);
});

async function deploymentProfile(t) {
  const directory = await fixture(t);
  const store = new SetupStore({ directory, processEnv: {} });
  await fs.writeFile(
    path.join(directory, 'classic', 'sitesetting.yml'),
    YAML.stringify([{ adx_sitesettingid: 'version', adx_name: 'Site/BootstrapV5Enabled', adx_value: 'false' }]),
  );
  const file = 'deployment-profiles/dev.deployment.yml';
  await fs.mkdir(path.join(directory, 'classic', 'deployment-profiles'));
  await fs.writeFile(
    path.join(directory, 'classic', file),
    YAML.stringify({ adx_sitesetting: [{ adx_sitesettingid: 'version', adx_value: 'true' }] }),
  );
  const write = async (pages) => {
    const mirage = { bootstrapVersion: 3, deploymentProfiles: { default: 'dev', profiles: { dev: { pages } } } };
    await fs.writeFile(store.file, YAML.stringify({ sites: { one: { source: 'classic', mirage } } }));
  };
  await write({ source: file });
  return { directory, store, write, file };
}

test('Setup reads the Bootstrap version from a deployment profile relative to the website', async (t) => {
  const { store } = await deploymentProfile(t);
  const [site] = (await store.snapshot()).sites;
  assert.deepEqual(site.facts?.bootstrapVersion, { value: 5, source: 'export' });
  assert.match(site.ignoredFacts[0], /bootstrapVersion: 3 is ignored/);
});

test('Setup and status compare the resolved deployment profile file of the website', async (t) => {
  const { directory, store, write, file } = await deploymentProfile(t);
  const watch = await watchConfiguration({ args: { config: store.file }, cwd: directory, site: 'one' });
  const identity = () => store.runtimeIdentity('one', 'Mirage');
  const before = await identity();
  await write({ sourceRoot: 'classic/' + file });
  assert.equal(await identity(), before);
  assert.deepEqual(await watch(), { changed: false, settings: [] });
  await write({ sourceRoot: file });
  assert.notEqual(await identity(), before);
  assert.deepEqual(await watch(), { changed: true, settings: ['deploymentProfiles'] });
});

test('Setup runs no module of a deployment profile to show the facts of a website', async (t) => {
  const directory = await fixture(t);
  const marker = path.join(directory, 'ran');
  await fs.writeFile(
    path.join(directory, 'dev.mjs'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, ''); export default {};`,
  );
  const mirage = { deploymentProfiles: { default: 'dev', profiles: { dev: { pages: 'dev.mjs' } } } };
  const store = new SetupStore({ directory, processEnv: {} });
  await fs.writeFile(store.file, YAML.stringify({ sites: { one: { source: 'classic', mirage } } }));
  const [site] = (await store.snapshot()).sites;
  assert.equal(site.facts.bootstrapVersion.value, 3);
  await assert.rejects(fs.access(marker));
  // The profiles of the page are those of a start, so the page says that these facts are not.
  assert.equal(site.facts.withoutProfile, 'dev');
  assert.match(siteFactsNote(esc, site), /Read without deployment profile dev: Setup does not run its pages module/);
});
