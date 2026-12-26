// @test-kind contract: onboarding uses the selected exports and preserves layer order and application choices on save.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { exportCandidates, listFolders } from '../lense/setup/preview.mjs';
import {
  createDocument,
  filesEdits,
  foundParts,
  quickSteps,
  selectedSolutions,
  targetOf,
} from '../lense/setup/quick.mjs';
import { startSetupServer } from '../lense/setup/server.mjs';
import { SetupStore } from '../lense/setup/store.mjs';

async function fixture(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'setup-onboard-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const write = async (name, body = '') => {
    const file = path.join(directory, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  };
  const website = async (id) => {
    await write(id + '/website.yml', 'adx_websiteid: demo\nadx_name: Sample\n');
    await write(id + '/web-pages/home/Home.webpage.yml', 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n');
  };
  const solution = (id) =>
    write(
      id + '/Other/Solution.xml',
      '<ImportExportXml><SolutionManifest><UniqueName>Core</UniqueName></SolutionManifest></ImportExportXml>',
    );
  return { directory, write, website, solution };
}

test('an empty folder and a metadata-only Solution can both start the API without an invented website or app', async (t) => {
  const { directory, solution } = await fixture(t);
  for (const hasSolution of [false, true]) {
    if (hasSolution) await solution('schema');
    const candidates = await exportCandidates({ directory });
    const parts = foundParts(candidates);
    for (const project of [true, false]) {
      const doc = createDocument({ parts, name: 'sample', project, candidates });
      const store = new SetupStore({ directory, project: project ? 'mirage.project.yml' : undefined, processEnv: {} });
      await store.validate(YAML.stringify(doc), null);
      const runtime = project ? doc : doc.sites.sample.mirage;
      assert.equal(runtime.runtime.kind, 'dataverse-api');
      assert.equal(runtime.dataverse.enabled, true);
      assert.equal((project ? doc.solutions : runtime.solutionRoots)?.length ?? 0, Number(hasSolution));
    }
  }
});

test('one folder can supply both a website and an app Solution, including when API-only is selected', async (t) => {
  const { directory, write, solution } = await fixture(t);
  await solution('combined');
  await write('combined/powerpagecomponents/id/powerpagecomponent.xml', '<powerpagecomponent />');
  await write('combined/AppModules/Demo/AppModule.xml', '<AppModule><UniqueName>Demo</UniqueName></AppModule>');
  const candidates = await exportCandidates({ directory });
  assert.deepEqual(
    candidates.portals.map((p) => p.value),
    ['combined'],
  );
  assert.deepEqual(
    candidates.solutions.map((p) => p.value),
    ['combined'],
  );
  assert.equal(foundParts(candidates).modelDriven, true);
  for (const parts of [foundParts(candidates), { api: true }]) {
    const doc = createDocument({ parts, name: 'demo', candidates });
    assert.deepEqual(doc.sites.demo.mirage.solutionRoots, ['combined']);
    assert.equal(doc.sites.demo.source, parts.website ? 'combined' : undefined);
  }
});

test('the configured source root is searched across sibling repos for XML and YAML exports without registering outside packs', async (t) => {
  const { directory, write, website } = await fixture(t);
  await write('tools/pack.mjs');
  await website('repos/site');
  await write('repos/metadata/solutions/demo/solution.yml', 'UniqueName: demo\n');
  await write('repos/other/other/solution.xml', '<SolutionManifest><UniqueName>Other</UniqueName></SolutionManifest>');
  await write('repos/other/appmodules/Demo/AppModule.xml', '<AppModule/>');
  await write('repos/external-pack/pack.mjs');
  const options = { directory: path.join(directory, 'tools'), sourceRoot: path.join(directory, 'repos') };
  const found = await exportCandidates(options);
  assert.deepEqual(
    found.portals.map((p) => p.value),
    ['site'],
  );
  assert.deepEqual(
    found.solutions.map((p) => p.value),
    ['metadata', 'other'],
  );
  assert.equal(found.solutions[1].apps.modelDriven, true);
  assert.deepEqual(
    found.packs.map((p) => p.value),
    ['./pack.mjs'],
  );
  assert.equal((await listFolders({ ...options, folder: '../repos/metadata' })).kind.type, 'solution');
});

test('Quick setup shows the configured default website of a multi-portal project', async (t) => {
  const { directory, website, write } = await fixture(t);
  for (const id of ['first', 'second']) await website(id);
  const doc = createDocument({
    parts: { website: true },
    name: 'demo',
    project: true,
    candidates: await exportCandidates({ directory }),
  });
  doc.defaultPortal = doc.portals[1].id;
  await write('mirage.project.yml', YAML.stringify(doc));
  const store = new SetupStore({ directory, project: 'mirage.project.yml', processEnv: {} });
  const snapshot = await store.snapshot();
  assert.equal(targetOf(snapshot, snapshot.settings.defaultSite).source, 'second');
});

test('Quick setup preserves explicit layer order and can clear inherited roots without changing another site', async (t) => {
  const { directory, solution, website, write } = await fixture(t);
  for (const name of ['base', 'extension', 'new']) await solution(name);
  await website('portal');
  const site = { source: 'portal', environments: { local: 'http://127.0.0.1:8787' } };
  const roots = ['extension', 'base'];
  await write(
    'paqvilo.config.yml',
    YAML.stringify({
      sourceRoot: '.',
      defaults: { mirage: { solutionRoots: roots, solutionOrder: 'explicit' } },
      sites: { one: site, two: { ...site } },
    }),
  );
  const store = new SetupStore({ directory, processEnv: {} });
  const snapshot = await store.snapshot();
  const target = targetOf(snapshot, 'one');
  assert.deepEqual(filesEdits(target, { solutions: ['base', 'extension'] }), []);
  assert.deepEqual(filesEdits(target, { solutions: ['base', 'new', 'extension'] })[0].value, [...roots, 'new']);
  await store.save({ revision: snapshot.revision, layer: 'shared', operations: filesEdits(target, { solutions: [] }) });
  const reopened = await store.snapshot();
  assert.deepEqual(targetOf(reopened, 'one').solutionRoots, []);
  assert.deepEqual(targetOf(reopened, 'two').solutionRoots, roots);
});

test('an existing empty folder is not a Solution, but a repository with a nested Solution is usable', async (t) => {
  const { directory, solution, write } = await fixture(t);
  await write('empty/README.md');
  await solution('repo/unpacked');
  const store = new SetupStore({ directory, processEnv: {} });
  for (const folder of ['empty', 'repo']) {
    const doc = createDocument({
      parts: { api: true },
      name: 'sample',
      candidates: { solutions: [{ value: folder }] },
    });
    await write('paqvilo.config.yml', YAML.stringify(doc));
    const snapshot = await store.snapshot();
    assert.equal(
      quickSteps(snapshot, targetOf(snapshot, 'sample'), null).find((s) => s.id === 'files').done,
      folder === 'repo',
    );
    assert.equal(
      snapshot.findings.some((f) => f.code === 'solution-layout'),
      folder === 'empty',
    );
  }
});

test('the fourth website and the Web API receive distinct ports, including when adding a project later', async (t) => {
  const { directory, website } = await fixture(t);
  for (let i = 0; i < 4; i++) await website('site' + i);
  const server = await startSetupServer({ directory, processEnv: {} });
  ownedFixture(t).add(() => server.close());
  const read = async (endpoint) => (await fetch(new URL('api/' + endpoint, server.url))).json();
  const options = await read('quick');
  const doc = createDocument({ ...options, parts: { website: true, api: true }, name: 'all' });
  const ports = Object.values(doc.sites)
    .flatMap((site) => [site.mirage.port, site.mirage.dataverse.port])
    .filter(Boolean);
  assert.equal(ports.length, 5);
  assert.equal(new Set(ports).size, 5);
  await fs.writeFile(path.join(directory, 'paqvilo.config.yml'), YAML.stringify(doc));
  assert.equal(ports.includes((await read('port')).port), false);
});

test('a website edit preserves differently cased Solution paths on case-sensitive filesystems', () => {
  assert.deepEqual(selectedSolutions(['Base', 'base'], ['base', 'Base']), ['Base', 'base']);
});

test('loose metadata is a usable Solution source but empty marker folders and READMEs are not', async (t) => {
  const { directory, write, solution } = await fixture(t);
  await write('empty/Entities/README.md');
  await write('repo/nested/Entities/demo/Entity.xml', '<Entity/>');
  await write('loose/Other/Customizations.xml', '<ImportExportXml/>');
  await solution('schema');
  await write('schema/AppModules/README.md');
  await write('schema/AppModules/Demo/.keep');
  assert.equal(foundParts(await exportCandidates({ directory })).api, true);
  const store = new SetupStore({ directory, processEnv: {} });
  const doc = createDocument({
    parts: { api: true },
    name: 'sample',
    candidates: { solutions: ['repo', 'loose', 'empty'].map((value) => ({ value })) },
  });
  await write('paqvilo.config.yml', YAML.stringify(doc));
  const snapshot = await store.snapshot();
  assert.deepEqual(
    targetOf(snapshot, 'sample').solutions.map((s) => s.recognized),
    [true, true, false],
  );
});
