// @test-kind contract: a draft holds only entries that a corrections file can hold and that are right for every profile they apply to (mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import YAML from 'yaml';
import { readCorrections } from '../lib/corrections.mjs';
import { hostedSite, recordId } from './support/hosted-site.mjs';

const ENVIRONMENTS = { dev: 'https://dev.example.test', test: 'https://test.example.test' };
const PAGES = { pages: { source: 'deployment-profiles/dev.yml' } };
const MODE = 'Orders/Mode';
const snippet = (number, name, value) => ['contentsnippet', recordId(number), name, { value }];
const exported = (site, number, name, value) =>
  site.write(
    `portal/content-snippets/r${number}.contentsnippet.yml`,
    `adx_contentsnippetid: ${recordId(number)}\nadx_name: ${name}\nadx_value: ${value}\n`,
  );
const entriesOf = (site, file = 'draft.yml') => YAML.parse(fs.readFileSync(site.file(file), 'utf8')).corrections;
async function drafted(site, ...args) {
  const { stdout } = await site.hosted('mirage', 'compare-hosted', ...args, '--draft', 'draft.yml', '--json');
  return JSON.parse(stdout);
}
const summary = (site) => entriesOf(site).map(({ profiles, set }) => [profiles, set]);

/** A site whose profile `test` extends `dev`, captured with the records `dev` and `test` of the hosted sites. */
async function inherited(t, { dev, test: other, local = { [MODE]: 'A' }, depth }) {
  const records = [];
  const profiles = { dev: PAGES, test: { extends: 'dev' } };
  const site = hostedSite(t, {
    records,
    environments: ENVIRONMENTS,
    mirage: { deploymentProfiles: { default: 'dev', profiles } },
    depth,
  });
  for (const [at, [name, value]] of Object.entries(local).entries()) exported(site, at + 1, name, value);
  records.push(...dev);
  await site.capture();
  if (other) {
    records.splice(0, Infinity, ...other);
    await site.capture({ env: 'test' });
  }
  return site;
}

test('an entry that would be wrong for a profile that extends its own is left out', async (t) => {
  const site = await inherited(t, { dev: [snippet(1, MODE, 'B')], test: [snippet(1, MODE, 'A')] });
  const { draft } = await drafted(site);
  assert.deepEqual(draft.added, []);
  assert.equal(draft.left.length, 1);
  assert.match(draft.left[0].why, /also applies to test, which has what its hosted site has without it/);
});

test('two profiles that need different values get the entry of the one that nothing else extends', async (t) => {
  const site = await inherited(t, { dev: [snippet(1, MODE, 'B')], test: [snippet(1, MODE, 'C')] });
  const { draft } = await drafted(site);
  assert.deepEqual(summary(site), [[['test'], 'C']]);
  assert.match(draft.left[0].why, /also applies to test, which needs another value/);
  await readCorrections({ files: [site.file('draft.yml')], root: site.file('') });
});

test('one entry serves both profiles that need the same value', async (t) => {
  const site = await inherited(t, { dev: [snippet(1, MODE, 'B')], test: [snippet(1, MODE, 'B')] });
  const { draft } = await drafted(site);
  assert.deepEqual(summary(site), [[['dev'], 'B']]);
  assert.deepEqual(draft.alsoFor, []);
  assert.match(draft.left[0].why, new RegExp(`the entry ${draft.added[0]} also applies to test`));
  // Alone, the other profile finds it in the file.
  const again = (await drafted(site, '--env', 'test')).draft;
  assert.deepEqual(again.added, []);
  assert.match(again.left[0].why, new RegExp(`the entry ${draft.added[0]} of this file changes it already`));
});

test('an entry that also applies to a profile which was not compared says so', async (t) => {
  const site = await inherited(t, { dev: [snippet(1, MODE, 'B')] });
  const { draft } = await drafted(site, '--env', 'dev');
  assert.deepEqual(
    draft.alsoFor.map(({ id, profiles }) => [id, profiles]),
    [[draft.added[0], ['test']]],
  );
  assert.match(fs.readFileSync(site.file('draft.yml'), 'utf8'), /# ALSO APPLIES TO test/);
  const { stdout } = await site.hosted('mirage', 'compare-hosted', '--env', 'dev', '--draft', 'other.yml');
  assert.match(
    stdout,
    /These also apply to profiles that extend the compared one.*:\n {2}Orders\/Mode \(hosted-dev-.*\): test/,
  );
});

test('a new record is not created for a profile whose hosted site lacks it', async (t) => {
  const made = { dev: [snippet(1, MODE, 'A'), snippet(5, 'Orders/New', 'B')], test: [snippet(1, MODE, 'A')] };
  const full = (await drafted(await inherited(t, made))).draft;
  assert.deepEqual(full.added, []);
  assert.match(full.left[0].why, /which has a hosted site without this record/);
  const partial = (await drafted(await inherited(t, { ...made, depth: 'Basic' }))).draft;
  assert.deepEqual(
    partial.alsoFor.map(({ profiles }) => profiles),
    [['test']],
  );
});

test('a profile that only the configuration declares is compared, however the environment spells its name', async (t) => {
  for (const deploymentProfile of ['dev', 'DEV', 'dev.deployment.yml']) {
    const environments = { uat: { url: ENVIRONMENTS.dev, deploymentProfile } };
    const site = hostedSite(t, { records: [snippet(1, MODE, 'B')], environments });
    exported(site, 1, MODE, 'A');
    await site.capture({ env: 'uat' });
    const run = await site.hosted('mirage', 'compare-hosted', '--env', 'uat', '--json');
    assert.equal(JSON.parse(run.stdout).comparisons?.[0].profile, 'dev', `${deploymentProfile}: ${run.stdout}`);
  }
});

test('a profile file that only the export has is named in its entries, or refused', async (t) => {
  const records = [snippet(1, MODE, 'B')];
  const environments = { dev: { url: ENVIRONMENTS.dev, deploymentProfile: 'dev' } };
  const site = hostedSite(t, { records, environments, mirage: { deploymentProfiles: undefined } });
  // A start finds such a profile by the file name that an export gives it.
  fs.renameSync(
    site.file('portal/deployment-profiles/dev.yml'),
    site.file('portal/deployment-profiles/dev.deployment.yml'),
  );
  exported(site, 1, MODE, 'A');
  await site.capture();
  const { draft } = await drafted(site, '--env', 'dev');
  assert.deepEqual(summary(site), [[['dev'], 'B']]);
  const catalogue = JSON.parse(fs.readFileSync(site.file('paqvilo.config.yml'), 'utf8'));
  const { mirage } = catalogue.sites.contoso;
  mirage.corrections = 'draft.yml';
  site.write('paqvilo.config.yml', catalogue);
  const { comparisons } = JSON.parse((await site.hosted('mirage', 'compare-hosted', '--env', 'dev', '--json')).stdout);
  const row = comparisons[0].rows.find(({ key, field }) => key === MODE && field === 'value');
  assert.equal(row.correction, draft.added[0]);

  delete mirage.corrections;
  mirage.deploymentProfiles = {
    default: 'main',
    profiles: { main: { pages: { source: 'deployment-profiles/main.yml' } } },
  };
  site.write('portal/deployment-profiles/main.yml', {});
  site.write('paqvilo.config.yml', catalogue);
  const refused = await drafted(site, '--env', 'dev');
  assert.equal(refused.error?.code, 'invalid_argument');
  assert.match(refused.error.message, /Add it to deploymentProfiles\.profiles/);
});

test('a link is compared by the record that it leads to, and no draft names one that is not here', async (t) => {
  const page = (number, name) => ['webpage', recordId(number), name, { partialurl: name }];
  const marker = (number, name, target) => ['sitemarker', recordId(number), name, { pageid: recordId(target) }];
  const site = hostedSite(t, {
    records: [
      page(10, 'Orders'),
      page(12, 'Archive'),
      page(14, 'Help'),
      marker(20, 'Same', 10),
      marker(21, 'Gone', 12),
      marker(22, 'Moved', 10),
    ],
  });
  // The page Orders has another ID here.
  for (const [number, name] of [
    [11, 'Orders'],
    [14, 'Help'],
  ])
    site.write(
      `portal/web-pages/${name}/${name}.webpage.yml`,
      `adx_webpageid: ${recordId(number)}\nadx_name: ${name}\nadx_partialurl: ${name}\nadx_isroot: true\n`,
    );
  site.write(
    'portal/sitemarker.yml',
    [
      [20, 'Same', 11],
      [21, 'Gone', 14],
      [22, 'Moved', 14],
    ].map(([id, name, target]) => ({
      adx_sitemarkerid: recordId(id),
      adx_name: name,
      adx_pageid: recordId(target),
    })),
  );
  await site.capture();
  const { comparisons, draft } = await drafted(site, '--env', 'dev');
  const resultOf = (name) => comparisons[0].rows.find((row) => row.key === name && row.field === 'pageid').result;
  assert.deepEqual(['Same', 'Gone', 'Moved'].map(resultOf), ['equal', 'differs', 'differs']);
  const markers = entriesOf(site).filter(({ target }) => target.sitemarker);
  assert.deepEqual(
    markers.map(({ target, set }) => [target.sitemarker, set]),
    [['Moved', recordId(11)]],
  );
  const why = draft.left.find(({ name }) => name.includes('Gone'))?.why;
  assert.match(why, /^it names the webpage Archive, which the export does not have$/);
});

test('a kept entry whose hosted value changed since is named', async (t) => {
  const records = [snippet(1, MODE, 'B'), snippet(2, 'Orders/Title', 'B')];
  const site = hostedSite(t, { records });
  exported(site, 1, MODE, 'A');
  exported(site, 2, 'Orders/Title', 'A');
  await site.capture();
  const first = (await drafted(site, '--env', 'dev')).draft;
  assert.deepEqual([first.added.length, first.changed], [2, []]);
  assert.deepEqual((await drafted(site, '--env', 'dev')).draft.changed, []);

  // A reason in other words is no other change.
  const text = fs.readFileSync(site.file('draft.yml'), 'utf8');
  fs.writeFileSync(site.file('draft.yml'), text.replaceAll('Generated, not reviewed.', 'Reviewed.'));
  records[0] = snippet(1, MODE, 'Z');
  await site.capture();
  const before = fs.readFileSync(site.file('draft.yml'), 'utf8');
  const { kept, changed } = (await drafted(site, '--env', 'dev')).draft;
  const id = entriesOf(site).find(({ target }) => target.contentsnippet === MODE).id;
  assert.deepEqual([kept.length, changed], [2, [id]]);
  assert.equal(fs.readFileSync(site.file('draft.yml'), 'utf8'), before);
  const { stdout } = await site.hosted('mirage', 'compare-hosted', '--env', 'dev', '--draft', 'draft.yml');
  assert.match(stdout, new RegExp(`this run would write another change, .*: ${id}\\.`));
});

test('a record that shares its name with an inactive one is named by its ID, and its entry applies', async (t) => {
  const site = hostedSite(t, { records: [] });
  site.write('portal/sitesetting.yml', [
    { adx_sitesettingid: recordId(1), adx_name: 'Orders/Flag', adx_value: 'a' },
    { adx_sitesettingid: recordId(2), adx_name: 'Orders/Flag', adx_value: 'b', statecode: 1 },
  ]);
  await site.capture();
  await drafted(site, '--env', 'dev');
  assert.deepEqual(
    entriesOf(site).map(({ target, active }) => [target, active]),
    [[{ sitesetting: recordId(1) }, false]],
  );
  const catalogue = JSON.parse(fs.readFileSync(site.file('paqvilo.config.yml'), 'utf8'));
  catalogue.sites.contoso.mirage.corrections = 'draft.yml';
  site.write('paqvilo.config.yml', catalogue);
  const { entries } = JSON.parse((await site.hosted('mirage', 'corrections', '--json')).stdout);
  assert.deepEqual(
    entries.map(({ status }) => status),
    ['applied'],
  );
});
