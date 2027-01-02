// @test-kind contract: a draft holds the entries of one environment for each profile, and names as no longer different only what the run compared and found equal (mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import YAML from 'yaml';
import { readCorrections } from '../lib/corrections.mjs';
import { hostedSite, recordId } from './support/hosted-site.mjs';

const DEV = 'https://dev.example.test';
const TEST = 'https://test.example.test';
const PAGES = { pages: { source: 'deployment-profiles/dev.yml' } };
const snippet = (number, name, value, state) => ['contentsnippet', recordId(number), name, { value }, state];
const exported = (site, number, name, value, more = '') =>
  site.write(
    `portal/content-snippets/r${number}.contentsnippet.yml`,
    `adx_contentsnippetid: ${recordId(number)}\nadx_name: ${name}\nadx_value: ${value}\n${more}`,
  );
/** The `draft` of compare-hosted for these options, or its `error`. */
async function drafted(site, file, ...args) {
  const { stdout } = await site.hosted('mirage', 'compare-hosted', ...args, '--draft', file, '--json');
  return JSON.parse(stdout);
}
const entriesOf = (site, file) => YAML.parse(fs.readFileSync(site.file(file), 'utf8')).corrections;
const withSettings = (site, settings) => {
  const catalogue = JSON.parse(fs.readFileSync(site.file('paqvilo.config.yml'), 'utf8'));
  Object.assign(catalogue.sites.contoso.mirage, settings);
  site.write('paqvilo.config.yml', catalogue);
};

/** A site with `Orders/Mode`, which is A here, B on the hosted dev and C on the hosted test; both are captured. */
async function twoEnvironments(t, { environments, deploymentProfiles }) {
  const records = [snippet(1, 'Orders/Mode', 'B')];
  const site = hostedSite(t, { records, environments, mirage: { deploymentProfiles } });
  if (!deploymentProfiles) fs.rmSync(site.file('portal/deployment-profiles'), { recursive: true });
  exported(site, 1, 'Orders/Mode', 'A');
  await site.capture();
  records[0] = snippet(1, 'Orders/Mode', 'C');
  await site.capture({ env: 'test' });
  return site;
}
const SHARED = {
  'without profiles': { environments: { dev: DEV, test: TEST }, name: 'the export' },
  'with one profile for both': {
    environments: {
      dev: { url: DEV, deploymentProfile: 'shared' },
      test: { url: TEST, deploymentProfile: 'shared' },
    },
    deploymentProfiles: { default: 'shared', profiles: { shared: PAGES } },
    name: 'shared',
  },
};
for (const [title, { name, ...options }] of Object.entries(SHARED))
  test(`two environments ${title} give no common draft`, async (t) => {
    const site = await twoEnvironments(t, options);
    const both = await drafted(site, 'both.yml');
    assert.equal(both.error?.code, 'invalid_argument');
    assert.match(both.error.message, new RegExp(`dev and test are all compared with ${name}, .*--env`));
    assert.equal(fs.existsSync(site.file('both.yml')), false);

    const first = await drafted(site, 'one.yml', '--env', 'dev');
    assert.equal(first.draft.added.length, 1);
    const before = fs.readFileSync(site.file('one.yml'), 'utf8');
    const second = await drafted(site, 'one.yml', '--env', 'test');
    assert.equal(second.error?.code, 'invalid_argument');
    assert.match(second.error.message, /and another environment than test/);
    assert.equal(fs.readFileSync(site.file('one.yml'), 'utf8'), before);

    const own = await drafted(site, 'two.yml', '--env', 'test');
    assert.deepEqual([own.draft.added.length, own.draft.kept], [1, []]);
    assert.notEqual(own.draft.added[0], first.draft.added[0]);
    assert.equal(entriesOf(site, 'two.yml')[0].set, 'C');
  });

test('environments with a profile each share one draft that can be read', async (t) => {
  const deploymentProfiles = { default: 'dev', profiles: { dev: PAGES, test: PAGES } };
  const site = await twoEnvironments(t, { environments: { dev: DEV, test: TEST }, deploymentProfiles });
  const { draft } = await drafted(site, 'both.yml');
  assert.equal(draft.added.length, 2);
  const { entries } = await readCorrections({ files: [site.file('both.yml')], root: site.file('') });
  assert.deepEqual(
    entries.map(({ profiles, set }) => [profiles, set.literal]),
    [
      [['dev'], 'B'],
      [['test'], 'C'],
    ],
  );
  assert.deepEqual((await drafted(site, 'both.yml', '--env', 'dev')).draft.kept, [draft.added[0]]);
});

const TWO_NAMES = {
  environments: { test: TEST, 'test-eu': 'https://eu.example.test' },
  mirage: { deploymentProfiles: { default: 'test', profiles: { test: PAGES, 'test-eu': PAGES } } },
};

test('an entry of a profile whose name starts the same is not named as no longer different', async (t) => {
  const site = hostedSite(t, { records: [snippet(1, 'Orders/Mode', 'B')], ...TWO_NAMES });
  exported(site, 1, 'Orders/Mode', 'A');
  await site.capture({ env: 'test' });
  await site.capture({ env: 'test-eu' });
  const { draft } = await drafted(site, 'draft.yml');
  assert.equal(draft.added.length, 2);
  const { resolved, kept } = (await drafted(site, 'draft.yml', '--profiles', 'test')).draft;
  assert.deepEqual([resolved, kept.length], [[], 1]);
});

test('only what was compared and is equal is no longer different', async (t) => {
  const records = [
    snippet(1, 'Orders/Unread', 'B'),
    snippet(3, 'Orders/Off', 'A', { statecode: 1 }),
    snippet(4, 'Orders/New', 'B'),
    ['sitesetting', recordId(5), 'Orders/Flag', { value: 'true' }],
    ['sitesetting', recordId(6), 'Orders/Other', { value: 'true' }],
  ];
  const site = hostedSite(t, { records });
  exported(site, 1, 'Orders/Unread', 'A');
  exported(site, 2, 'Orders/Gone', 'A');
  exported(site, 3, 'Orders/Off', 'A');
  const settings = (flag) =>
    site.write('portal/sitesetting.yml', [
      { adx_sitesettingid: recordId(5), adx_name: 'Orders/Flag', adx_value: flag },
      { adx_sitesettingid: recordId(6), adx_name: 'Orders/Other', adx_value: 'false' },
    ]);
  settings('false');
  const { file } = await site.capture();
  const first = await drafted(site, 'draft.yml', '--env', 'dev');
  assert.equal(first.draft.added.length, 6, JSON.stringify(first.draft));
  const idOf = (name) => entriesOf(site, 'draft.yml').find(({ target }) => Object.values(target)[0] === name).id;

  // The table of the snippets can no longer be read, and a correction closes the difference of Orders/Other.
  const capture = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { contentsnippet, ...others } = capture.records;
  fs.writeFileSync(
    file,
    JSON.stringify({ ...capture, records: others, notReadable: { contentsnippet: 'the person may not read it' } }),
  );
  site.write('active.yml', {
    corrections: entriesOf(site, 'draft.yml').filter(({ id }) => id === idOf('Orders/Other')),
  });
  withSettings(site, { corrections: 'active.yml' });
  settings('true');
  const second = await drafted(site, 'draft.yml', '--env', 'dev');
  assert.deepEqual(second.draft.resolved, [idOf('Orders/Flag')]);
  assert.deepEqual(second.draft.kept, [idOf('Orders/Other')]);

  // Each of the snippets is now in the export as on the hosted site.
  fs.writeFileSync(file, JSON.stringify({ ...capture, records: { ...others, contentsnippet } }));
  exported(site, 1, 'Orders/Unread', 'B');
  exported(site, 2, 'Orders/Gone', 'A', 'statecode: 1\n');
  exported(site, 3, 'Orders/Off', 'A', 'statecode: 1\n');
  exported(site, 4, 'Orders/New', 'B');
  const third = await drafted(site, 'draft.yml', '--env', 'dev');
  assert.deepEqual(
    third.draft.resolved.toSorted(),
    ['Orders/Unread', 'Orders/Gone', 'Orders/Off', 'Orders/New', 'Orders/Flag'].map(idOf).toSorted(),
  );
});

test('a web role that both sides have again is no longer different', async (t) => {
  const [readers, editors, orders] = [recordId(30), recordId(31), recordId(18)];
  const permission = { entitylogicalname: 'x_order', scope: 756150000, read: true };
  const site = hostedSite(t, {
    records: [
      ['webrole', readers, 'Readers', {}],
      ['webrole', editors, 'Editors', {}],
      ['tablepermission', orders, 'Orders', { ...permission, adx_entitypermission_webrole: [readers] }],
    ],
  });
  for (const [id, name] of [
    [readers, 'Readers'],
    [editors, 'Editors'],
  ])
    site.write(`portal/web-roles/${name}.webrole.yml`, `adx_webroleid: ${id}\nadx_name: ${name}\n`);
  const assign = (...roles) =>
    site.write('portal/table-permissions/Orders.tablepermission.yml', {
      adx_entitypermissionid: orders,
      adx_entityname: 'Orders',
      adx_entitylogicalname: 'x_order',
      adx_scope: 756150000,
      adx_read: true,
      adx_entitypermission_webrole: roles,
    });
  assign(editors);
  await site.capture();
  await drafted(site, 'draft.yml', '--env', 'dev');
  const idOf = (change) => entriesOf(site, 'draft.yml').find((entry) => entry[change]).id;
  assign(readers, editors);
  const half = (await drafted(site, 'draft.yml', '--env', 'dev')).draft;
  assert.deepEqual([half.resolved, half.kept], [[idOf('include')], [idOf('exclude')]]);
  assign(readers);
  const closed = (await drafted(site, 'draft.yml', '--env', 'dev')).draft;
  assert.deepEqual(closed.resolved.toSorted(), [idOf('include'), idOf('exclude')].toSorted());
});

test('compare-data names no entry of a record that hostedData does not select', async (t) => {
  const records = [snippet(1, 'Orders/Title', 'B'), snippet(2, 'Footer', 'B')];
  const hostedData = { texts: { records: { contentsnippet: ['Orders/*'] } } };
  const site = hostedSite(t, { records, mirage: { hostedData } });
  exported(site, 1, 'Orders/Title', 'A');
  exported(site, 2, 'Footer', 'A');
  await site.capture();
  await drafted(site, 'draft.yml', '--env', 'dev');
  const { comparison } = await site.compareData('--draft-corrections', 'draft.yml');
  assert.deepEqual([comparison.corrections.kept.length, comparison.corrections.resolved], [1, []]);
});
