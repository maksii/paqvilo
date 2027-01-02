// @test-kind contract: compare-hosted and capture-configuration read the whole export whatever deployment profiles a site has, and an empty hosted setting is no difference (mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { selection } from '../compare-profiles.mjs';
import { compareHosted } from '../lib/hosted-comparison.mjs';
import { hostedSite, recordId } from './support/hosted-site.mjs';

const CLIENT_SECRET = 'Authentication/OpenIdConnect/Sample/ClientSecret';
const APP_SECRET = 'Authentication/OpenAuth/Sample/AppSecret';
const SECRET = 'winter holiday marker one';
const LOCAL_SECRET = 'autumn holiday marker three';
const UNPROVEN = 'zebra lands at noon';

/** Records of the export: [id, name, value, more fields]. */
const exported = (kind, rows) =>
  rows
    .map(([id, name, value = '', more = {}]) =>
      [`- adx_${kind}id: ${id}`, `adx_name: ${name}`, `adx_value: "${value}"`]
        .concat(Object.entries(more).map(([field, text]) => `${field}: ${text}`))
        .join('\n  '),
    )
    .join('\n') + '\n';
const settings = ({ write }, rows) => write('portal/sitesetting.yml', exported('sitesetting', rows));
const snippets = ({ write }, rows) => write('portal/contentsnippet.yml', exported('contentsnippet', rows));

/** A site whose export has no profile file of its own. */
function siteOf(t, { deploymentProfiles, ...options } = {}) {
  const site = hostedSite(t, { ...options, mirage: { deploymentProfiles } });
  if (!deploymentProfiles) fs.rmSync(site.file('portal/deployment-profiles'), { recursive: true });
  return site;
}
const PAGES = { pages: { source: 'deployment-profiles/dev.yml' } };
const VARIABLES = { environmentVariables: 'settings/dev.json' };
const CONNECTIONS = { connectionReferences: 'settings/dev.json' };
const BOTH = { ...PAGES, ...VARIABLES };
const PROFILES = {
  'no deploymentProfiles': undefined,
  'deploymentProfiles without a profile': { profiles: {} },
  'no profile and both sections off': { profiles: {}, enabled: { pages: false, environmentVariables: false } },
  'an empty pages profile': { profiles: { dev: PAGES } },
  'an empty variables profile': { profiles: { dev: VARIABLES } },
  'a profile with connection references alone': { profiles: { dev: CONNECTIONS } },
  'two profiles': { default: 'dev', profiles: { dev: BOTH, test: PAGES } },
  'a profile with both sections off': {
    profiles: { dev: BOTH },
    enabled: { pages: false, environmentVariables: false },
  },
};

const differences = ({ rows }) =>
  Object.fromEntries(
    rows.filter(({ result }) => result !== 'equal').map(({ kind, key, result }) => [`${kind} ${key}`, result]),
  );

for (const [name, deploymentProfiles] of Object.entries(PROFILES))
  test(`the export is compared with ${name}`, async (t) => {
    const site = siteOf(t, {
      deploymentProfiles,
      records: [
        ['contentsnippet', recordId(1), 'Orders/Same', { value: 'Unchanged text' }],
        ['contentsnippet', recordId(2), 'Orders/Banner', { value: 'Hosted banner' }],
        ['contentsnippet', recordId(3), 'Orders/HostedOnly', { value: 'Only hosted' }],
      ],
      variables: [{ name: 'x_Count', hosted: '12' }, { name: 'x_Unset' }],
    });
    snippets(site, [
      [recordId(1), 'Orders/Same', 'Unchanged text'],
      [recordId(2), 'Orders/Banner', 'Exported banner'],
      [recordId(4), 'Orders/LocalOnly', 'Only here'],
    ]);
    site.write('settings/dev.json', { EnvironmentVariables: [], ConnectionReferences: [] });
    site.write(
      'solution/Other/Customizations.xml',
      '<ImportExportXml><connectionreferences><connectionreference connectionreferencelogicalname="x_mail"><connectorid>/providers/Microsoft.PowerApps/apis/shared_sample</connectorid></connectionreference></connectionreferences></ImportExportXml>',
    );
    const { capture } = await site.capture();
    assert.deepEqual(capture.variables.asked.toSorted(), ['x_Count', 'x_Unset']);
    const { status, stdout, comparison } = await site.compare('--draft', 'out/draft.yml');
    assert.equal(status, 0, stdout);
    assert.deepEqual(differences(comparison), {
      'contentsnippet Orders/Banner': 'differs',
      'contentsnippet Orders/HostedOnly': 'hosted-only',
      'contentsnippet Orders/LocalOnly': 'local-only',
      'environmentvariable x_Count': 'hosted-only',
    });
    const { equal, differs, localOnly, hostedOnly, notReadable } = comparison.counts;
    // The fields and the state of the home page, the first snippet and the state of the second, and a variable without a value.
    assert.deepEqual(
      { equal, differs, localOnly, hostedOnly, notReadable },
      {
        equal: 8,
        differs: 1,
        localOnly: 1,
        hostedOnly: 2,
        notReadable: 0,
      },
    );
    assert.deepEqual(comparison.undefinedVariables, ['x_Count', 'x_Unset']);
    assert.equal(JSON.parse(stdout).draft.added.length, 4);
  });

test('doctor counts the differences of a site without profiles', async (t) => {
  const site = siteOf(t, { records: [['contentsnippet', recordId(1), 'Orders/Same', { value: 'Unchanged text' }]] });
  snippets(site, [[recordId(1), 'Orders/Same', 'Unchanged text']]);
  await site.capture();
  const { stdout } = await site.hosted('lense', 'doctor', '--mirage');
  assert.match(stdout, /hosted configuration: dev captured, 0 days old, 0 differences/);
});

test('exported records of a kind that only some profile patches are not taken for hosted ones', async (t) => {
  const list = (number, name) => ['list', recordId(number), name, {}];
  const site = siteOf(t, {
    deploymentProfiles: { default: 'dev', profiles: { dev: PAGES, test: { pages: 'local/test.yml' } } },
    records: [list(1, 'Orders'), list(2, 'Invoices'), list(3, 'Only hosted')],
  });
  for (const [number, name] of [
    [1, 'Orders'],
    [2, 'Invoices'],
  ])
    site.write(`portal/lists/${name}.list.yml`, `adx_entitylistid: ${recordId(number)}\nadx_name: ${name}\n`);
  site.write('local/test.yml', { adx_entitylist: [{ adx_entitylistid: recordId(1), adx_pagesize: 5 }] });
  const { capture } = await site.capture();
  assert.equal(capture.records.list.length, 3, 'the capture holds the kind');
  const { comparison } = await site.compare();
  assert.deepEqual(differences(comparison), { 'list Only hosted': 'hosted-only' });
});

test('a comparison without the export is refused, as every hosted record would look new', async (t) => {
  const site = siteOf(t, { records: [['contentsnippet', recordId(1), 'Orders/Same', { value: 'Text' }]] });
  await site.capture();
  const { cfg, config, inputs } = await selection({ config: site.file('paqvilo.config.yml'), site: 'contoso' });
  const targets = [{ profile: null, environment: 'dev' }];
  const given = { cfg, profileConfig: config, targets };
  await assert.rejects(compareHosted({ ...given, inputs: { ...inputs, sourceDir: null } }), /has no portal export/);
  assert.equal((await compareHosted({ ...given, inputs }))[0].compared, true);
});

test('a hosted setting without a value is equal to an empty one, an absent one and nothing else', async (t) => {
  for (const deploymentProfiles of [undefined, { profiles: { dev: PAGES } }]) {
    const names = { secret: APP_SECRET, plain: 'Orders/Note' };
    const hosted = [
      [1, names.secret, {}],
      [2, names.plain, { value: '' }],
      [3, `${names.secret}/Two`, { value: '' }],
      [4, `${names.plain}/Two`, {}],
      // These three are differences.
      [5, CLIENT_SECRET, { value: SECRET }],
      [6, 'Orders/Filled', {}],
      [7, 'Orders/Bound', { source: 1, envvar_schema: 'x_Sample' }],
    ];
    const site = siteOf(t, {
      deploymentProfiles,
      records: hosted.map(([number, name, fields]) => ['sitesetting', recordId(number), name, fields]),
    });
    settings(site, [
      [recordId(3), `${names.secret}/Two`],
      [recordId(4), `${names.plain}/Two`],
      [recordId(6), 'Orders/Filled', 'true'],
    ]);
    await site.capture();
    const { status, stdout, comparison } = await site.compare('--draft', 'out/draft.yml', '--report', 'out/owner.md');
    assert.equal(status, 0, stdout);
    assert.deepEqual(differences(comparison), {
      [`sitesetting ${CLIENT_SECRET}`]: 'hosted-only',
      'sitesetting Orders/Filled': 'local-only',
      'sitesetting Orders/Bound': 'hosted-only',
    });
    const draft = fs.readFileSync(site.file('out/draft.yml'), 'utf8');
    assert.deepEqual(draft.match(/FILL IN .*?: <\w+>/g), [
      `FILL IN from your own vault: sitesetting ${CLIENT_SECRET}: <secret>`,
    ]);
    for (const text of [draft, stdout, fs.readFileSync(site.file('out/owner.md'), 'utf8')])
      assert.ok(!text.includes(SECRET));
  }
});

test('the state of a record with the name of a secret is read, not hashed', async (t) => {
  const inactive = { statecode: 1 };
  const site = siteOf(t, {
    records: [
      ['sitesetting', recordId(1), CLIENT_SECRET, { value: SECRET }, inactive],
      ['sitesetting', recordId(2), APP_SECRET, { value: SECRET }, inactive],
    ],
  });
  settings(site, [[recordId(1), CLIENT_SECRET, LOCAL_SECRET, { statecode: 1 }]]);
  const { capture } = await site.capture();
  assert.deepEqual(
    capture.records.sitesetting.map(({ values }) => values.statecode),
    [{ text: 'inactive' }, { text: 'inactive' }],
  );
  assert.deepEqual(differences((await site.compare()).comparison), {});
});

// @test-kind security: the files of --draft and --report are made to be passed on, so they hold no value that the capture keeps as a hash
test('a text that repeats a secret or unproven value of the export stands in no draft and no report', async (t) => {
  const site = siteOf(t, {
    records: [
      ['sitesetting', recordId(1), CLIENT_SECRET, { value: SECRET }],
      ['sitesetting', recordId(2), 'Orders/Region', { value: UNPROVEN }],
      ['contentsnippet', recordId(3), 'Orders/First', { value: 'Hosted first' }],
      ['contentsnippet', recordId(4), 'Orders/Second', { value: 'Hosted second' }],
      ['contentsnippet', recordId(5), 'Orders/Third', { value: 'Hosted third' }],
      ['contentsnippet', recordId(6), 'Orders/HostedOnly', { value: `Note: ${LOCAL_SECRET}` }],
    ],
  });
  settings(site, [
    [recordId(1), CLIENT_SECRET, SECRET],
    [recordId(2), 'Orders/Region', UNPROVEN],
    [recordId(7), APP_SECRET, LOCAL_SECRET],
  ]);
  snippets(site, [
    [recordId(3), 'Orders/First', `Note: ${SECRET}`],
    [recordId(4), 'Orders/Second', `Note: ${UNPROVEN}`],
    [recordId(5), 'Orders/Third', 'Exported third'],
  ]);
  await site.capture();
  const { status, stdout, comparison } = await site.compare('--draft', 'out/draft.yml', '--report', 'out/owner.md');
  assert.equal(status, 0, stdout);
  assert.equal(comparison.counts.differs, 3, 'the texts are still compared');
  const [draft, report] = ['out/draft.yml', 'out/owner.md'].map((file) => fs.readFileSync(site.file(file), 'utf8'));
  for (const text of [stdout, draft, report])
    for (const value of [SECRET, UNPROVEN, LOCAL_SECRET]) assert.ok(!text.includes(value), value);
  for (const text of [draft, report]) assert.match(text, /Hosted third/, 'an ordinary text stays readable');
  assert.match(draft, /FILL IN from your own vault: contentsnippet Orders\/HostedOnly/);
});
