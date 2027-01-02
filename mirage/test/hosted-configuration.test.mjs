// @test-kind contract: paqvilo mirage capture-configuration and compare-hosted, their draft and owner report, and the line of doctor (mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import YAML from 'yaml';
import { selection } from '../compare-profiles.mjs';
import { applyVariableCorrections } from '../lib/corrections-apply.mjs';
import { readCorrections } from '../lib/corrections.mjs';
import { captureConfiguration } from '../lib/hosted-capture.mjs';
import { organisationOrigin } from '../lib/hosted-configuration.mjs';
import { hostedDraft } from '../lib/hosted-draft.mjs';
import { portalField } from '../lib/portal-field.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { contosoCatalogue, smallPortal } from '../../test/helpers/small-portal.mjs';
import { privilegeAnswer, USER } from './support/hosted-site.mjs';

const SITE = '11111111-1111-4111-8111-111111111111';
const HOME = '44444444-4444-4444-8444-444444444444';
const id = (number) => `22222222-2222-4222-8222-${String(number).padStart(12, '0')}`;
const LOCAL_SECRET = 'invented-local-secret-0001';
const HOSTED_SECRET = 'invented-hosted-secret-0002';
const HOSTED_KEY = 'invented-hosted-key-00003';
const COOKIE = 'invented-session-cookie-0004';
const SECRETS = [LOCAL_SECRET, HOSTED_SECRET, HOSTED_KEY, COOKIE];
const LONG_TEXT = 'A long hosted text. '.repeat(10).trim();
const LONG_LOCAL = 'A long local text. '.repeat(10).trim();

/** What the hosted site has: [kind, id, name, fields, inactive]. */
const HOSTED = [
  ['contentsnippet', id(1), 'Orders/Banner', { value: 'Hosted banner' }],
  ['contentsnippet', id(2), 'Orders/Same', { value: 'Unchanged text' }],
  ['contentsnippet', id(3), 'Orders/Retired', { value: 'Old' }, true],
  ['contentsnippet', id(5), 'Orders/HostedOnly', { value: 'Only hosted' }],
  ['contentsnippet', id(6), 'Orders/Long', { value: LONG_TEXT }],
  ['contentsnippet', id(7), 'Orders/Spaces', { value: 'One line  ' }],
  ['sitesetting', id(10), 'Search/Enabled', { value: 'true' }],
  ['sitesetting', id(11), 'Webapi/x_order/fields', { value: 'x_name,x_total' }],
  ['sitesetting', id(12), 'Authentication/OpenIdConnect/Sample/ClientSecret', { value: HOSTED_SECRET }],
  ['sitesetting', id(13), 'Site/HostedVariable', { source: 1, envvar_schema: 'x_HostedOnly' }],
  ['sitemarker', id(15), 'Start', { pageid: id(20) }],
  ['webtemplate', id(16), 'Header', { source: '<header>Hosted</header>\n<p>Two lines</p>' }],
  ['webrole', id(30), 'Readers', {}],
  ['webrole', id(31), 'Editors', {}],
  ['webrole', id(32), 'Hosted Role', {}],
  [
    'tablepermission',
    id(18),
    'Orders',
    {
      entitylogicalname: 'x_order',
      scope: 756150000,
      read: true,
      write: true,
      adx_entitypermission_webrole: [id(30), id(32)],
    },
  ],
];
const TYPES = {
  webpage: 2,
  webfile: 3,
  contentsnippet: 7,
  webtemplate: 8,
  sitesetting: 9,
  webrole: 11,
  sitemarker: 13,
  tablepermission: 18,
};
const SETS = Object.fromEntries(
  Object.keys(TYPES).map((kind) => [kind === 'tablepermission' ? 'adx_entitypermissions' : `adx_${kind}s`, kind]),
);
const VARIABLES = [
  { schemaname: 'x_ServiceUrl', type: 100000000, value: 'https://hosted.example.com/api' },
  { schemaname: 'x_ApiKey', type: 100000005, value: HOSTED_KEY },
  { schemaname: 'x_HostedOnly', type: 100000000, value: 'hosted' },
];

const ROLES = 'adx_entitypermission_webrole';
const enhancedRow = ([kind, key, name, fields, inactive]) => ({
  powerpagecomponentid: key,
  name,
  statecode: inactive ? 1 : 0,
  content: JSON.stringify(fields),
  _powerpagesitelanguageid_value: null,
  type: TYPES[kind],
});
function standardRow([kind, key, name, { [ROLES]: roles, ...fields }, inactive], { expand } = {}) {
  const own = Object.entries(fields).map(([field, value]) =>
    /^(?:pageid|contentsnippetlanguageid)$/.test(field) ? [`_adx_${field}_value`, value] : [`adx_${field}`, value],
  );
  // The organisation gives the roles of a permission only when they are asked for.
  // Each list comes with a next link, also an empty or a complete one.
  if (expand?.startsWith(ROLES))
    own.push([ROLES, (roles ?? []).map((role) => ({ adx_webroleid: role }))], [`${ROLES}@odata.nextLink`, 'https://x']);
  const idColumn = kind === 'tablepermission' ? 'adx_entitypermissionid' : `adx_${kind}id`;
  const nameColumn = kind === 'tablepermission' ? 'adx_entityname' : 'adx_name';
  return { [idColumn]: key, [nameColumn]: name, statecode: inactive ? 1 : 0, ...Object.fromEntries(own) };
}

/** An organisation on loopback. `answer(url)` can replace an answer with [status, headers, body]. */
async function organisation(
  t,
  { model = 'standard', hosted = HOSTED, domain = null, depth = 'Global', answer = () => null } = {},
) {
  const requests = [];
  const page = { webpage: ['webpage', HOME, 'Home', {}] };
  const all = [page.webpage, ...hosted];
  const rowsOf = (url) => {
    const set = url.pathname.split('/').at(-1);
    const filter = url.searchParams.get('$filter') ?? '';
    if (set === 'WhoAmI') return { UserId: USER };
    // By default the person reads every row, as the recorded one does.
    const right = url.pathname.includes('/api/data/v9.2/') ? privilegeAnswer(url, depth) : undefined;
    if (right) return right;
    if (set === `systemusers(${USER})`)
      return { fullname: 'Sample Reader', internalemailaddress: 'reader@example.com' };
    const isSite = set.endsWith(`(${SITE})`);
    if (model === 'enhanced' && isSite && set.startsWith('powerpagesites'))
      return { powerpagesiteid: SITE, name: 'Contoso', primarydomainname: domain };
    if (model === 'standard' && isSite && set.startsWith('adx_websites'))
      return { adx_websiteid: SITE, adx_name: 'Contoso', adx_primarydomainname: domain };
    if (set === 'powerpagesites' || set === 'adx_websites') return { value: [] };
    if (set === 'environmentvariabledefinitions')
      return {
        value: VARIABLES.filter(({ schemaname }) => filter.includes(`'${schemaname}'`)).map(({ value, ...row }) => ({
          ...row,
          environmentvariabledefinition_environmentvariablevalue: [{ value }],
        })),
      };
    if (model === 'enhanced' && set === 'powerpagecomponents') {
      const type = Number(/powerpagecomponenttype eq (\d+)/.exec(filter)?.[1]);
      return { value: all.map(enhancedRow).filter((row) => row.type === type) };
    }
    if (model === 'standard' && SETS[set])
      return {
        value: all
          .filter(([kind]) => kind === SETS[set])
          .map((row) => standardRow(row, { expand: url.searchParams.get('$expand') })),
      };
    return null;
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, path: url.pathname, cookie: req.headers.cookie });
    const replaced = answer(url, rowsOf(url));
    if (replaced) return res.writeHead(replaced[0], replaced[1]).end(replaced[2]);
    const body = rowsOf(url);
    return res
      .writeHead(body ? 200 : 404, { 'content-type': 'application/json', 'set-cookie': `session=${COOKIE}` })
      .end(JSON.stringify(body ?? { error: {} }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => new Promise((resolve) => server.close(resolve)));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests };
}

/** What a signed-in browser gives the capture: a request context with the cookies of the person. */
const browserRequest = {
  fetch: async (url, { method, headers, maxRedirects }) => {
    assert.equal(maxRedirects, 0);
    const response = await fetch(url, {
      method,
      headers: { ...headers, cookie: `session=${COOKIE}` },
      redirect: 'manual',
    });
    const body = Buffer.from(await response.arrayBuffer());
    return {
      status: () => response.status,
      headers: () => Object.fromEntries(response.headers),
      body: async () => body,
    };
  },
};

const definition = (name, type) =>
  `<environmentvariabledefinition schemaname="${name}"><displayname default="${name}"/><type>${type}</type></environmentvariabledefinition>`;

/** A site whose profile dev differs from the hosted environment dev in each way the comparison knows. */
async function site(t, { environments, mirage = {}, ...options } = {}) {
  const reference = await organisation(t, options);
  const portal = smallPortal(t, {
    catalogue: contosoCatalogue(
      {
        port: 0,
        solutionRoots: ['solution'],
        // Nothing uses this variable, so its value is readable only after a review.
        plainValues: ['x_HostedOnly'],
        deploymentProfiles: {
          default: 'dev',
          profiles: {
            dev: {
              pages: { source: 'deployment-profiles/dev.deployment.yml' },
              environmentVariables: 'settings/dev.json',
            },
            test: { pages: { source: 'deployment-profiles/test.deployment.yml' } },
          },
        },
        ...mirage,
      },
      environments ?? { dev: 'https://dev.example.com', test: 'https://test.example.com' },
    ),
  });
  const { write } = portal;
  const records = (kind, rows) =>
    rows
      .map(([key, name, field, value]) => `- adx_${kind}id: ${key}\n  adx_name: ${name}\n  adx_${field}: ${value}\n`)
      .join('');
  for (const [key, name, value] of [
    [id(1), 'Orders/Banner', 'Exported banner'],
    [id(2), 'Orders/Same', 'Unchanged text'],
    [id(3), 'Orders/Retired', 'Old'],
    [id(4), 'Orders/LocalOnly', 'Only here'],
    [id(6), 'Orders/Long', LONG_LOCAL],
    [id(7), 'Orders/Spaces', 'One line'],
  ])
    write(
      `portal/content-snippets/${key}.contentsnippet.yml`,
      `adx_contentsnippetid: ${key}\nadx_name: ${name}\nadx_value: ${value}\n`,
    );
  write(
    'portal/sitesetting.yml',
    records('sitesetting', [
      [id(10), 'Search/Enabled', 'value', 'false'],
      [id(11), 'Webapi/x_order/fields', 'value', 'x_name'],
      [id(12), 'Authentication/OpenIdConnect/Sample/ClientSecret', 'value', LOCAL_SECRET],
    ]),
  );
  write('portal/sitemarker.yml', records('sitemarker', [[id(15), 'Start', 'pageid', HOME]]));
  write('portal/web-templates/header/Header.webtemplate.yml', `adx_webtemplateid: ${id(16)}\nadx_name: Header\n`);
  write('portal/web-templates/header/Header.webtemplate.source.html', '<header>Local</header>');
  write(
    'portal/table-permissions/Orders.tablepermission.yml',
    `adx_entitypermissionid: ${id(18)}\nadx_entityname: Orders\nadx_entitylogicalname: x_order\nadx_scope: 756150000\nadx_read: true\nadx_entitypermission_webrole:\n- ${id(31)}\n`,
  );
  write(
    'portal/webrole.yml',
    [
      [id(30), 'Readers'],
      [id(31), 'Editors'],
    ]
      .map(([key, name]) => `- adx_webroleid: ${key}\n  adx_name: ${name}\n`)
      .join(''),
  );
  write('portal/deployment-profiles/dev.deployment.yml', {
    adx_contentsnippet: [{ adx_contentsnippetid: id(1), adx_value: 'Profile banner' }],
  });
  write('portal/deployment-profiles/test.deployment.yml', {});
  write(
    'solution/Other/Solution.xml',
    '<ImportExportXml><SolutionManifest><UniqueName>Sample</UniqueName></SolutionManifest></ImportExportXml>',
  );
  write(
    'solution/environmentvariabledefinitions/x_ServiceUrl/environmentvariabledefinition.xml',
    definition('x_ServiceUrl', 100000000),
  );
  write(
    'solution/environmentvariabledefinitions/x_ApiKey/environmentvariabledefinition.xml',
    definition('x_ApiKey', 100000005),
  );
  write('settings/dev.json', {
    EnvironmentVariables: [
      { SchemaName: 'x_ServiceUrl', Value: 'https://local.example.com/api' },
      { SchemaName: 'x_Undefined', Value: 'here' },
    ],
  });
  const capture = async (options) => {
    const values = {
      config: portal.file('paqvilo.config.yml'),
      site: 'contoso',
      env: 'dev',
      organisation: reference.origin,
    };
    return captureConfiguration(await selection(values), values, (read) => read(browserRequest), options);
  };
  const compare = async (...args) => {
    const result = await portal.hosted('mirage', 'compare-hosted', ...args, '--json');
    return { ...result, report: JSON.parse(result.stdout) };
  };
  return { ...portal, reference, capture, compare };
}

const read = (file) => fs.readFileSync(file, 'utf8');
/** Every file below a folder with its text. */
const filesBelow = (folder) =>
  fs
    .readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
const results = ({ report }) =>
  Object.fromEntries(
    report.comparisons[0].rows
      .filter(({ result }) => result !== 'equal')
      .map(({ kind, key, label, field, result }) => [`${kind} ${label ?? key}${field ? ' ' + field : ''}`, result]),
  );
const DIFFERENCES = {
  'contentsnippet Orders/Banner value': 'differs',
  'contentsnippet Orders/HostedOnly': 'hosted-only',
  'contentsnippet Orders/LocalOnly': 'local-only',
  'contentsnippet Orders/Long value': 'differs',
  'contentsnippet Orders/Retired statecode': 'differs',
  'contentsnippet Orders/Spaces value': 'differs',
  'environmentvariable x_ApiKey value': 'hosted-only',
  'environmentvariable x_HostedOnly value': 'hosted-only',
  'environmentvariable x_ServiceUrl value': 'differs',
  'environmentvariable x_Undefined value': 'local-only',
  'sitemarker Start pageid': 'differs',
  'sitesetting Authentication/OpenIdConnect/Sample/ClientSecret value': 'differs',
  'sitesetting Search/Enabled value': 'differs',
  'sitesetting Site/HostedVariable': 'hosted-only',
  'sitesetting Webapi/x_order/fields value': 'differs',
  'tablepermission Orders entitypermission_webrole': 'hosted-only',
  'tablepermission Orders write': 'differs',
  'webrole Hosted Role': 'hosted-only',
  'webtemplate Header source': 'differs',
};

for (const model of ['standard', 'enhanced'])
  test(`a capture of the ${model} data model gives every class of difference`, async (t) => {
    const { capture, compare } = await site(t, { model });
    const taken = await capture();
    assert.equal(taken.capture.dataModel, model);
    assert.equal(taken.capture.identity, 'Sample Reader');
    const compared = await compare('--env', 'dev');
    assert.equal(compared.status, 0, compared.stdout);
    assert.deepEqual(results(compared), DIFFERENCES);
    const { counts, capture: facts } = compared.report.comparisons[0];
    assert.equal(facts.ageDays, 0);
    // Three rows are about the roles of one permission.
    assert.equal(counts.open, Object.keys(DIFFERENCES).length + 2 - 1, 'white space alone is not open');
    assert.ok(counts.equal > 0);
  });

for (const model of ['standard', 'enhanced'])
  test(`a site of the ${model} data model without profiles compares the export alone`, async (t) => {
    const { capture, compare, file } = await site(t, { model, mirage: { deploymentProfiles: undefined } });
    fs.rmSync(file('portal/deployment-profiles'), { recursive: true });
    const taken = await capture();
    assert.deepEqual(taken.capture.variables.asked.toSorted(), ['x_ApiKey', 'x_HostedOnly', 'x_ServiceUrl']);
    const compared = await compare('--env', 'dev');
    assert.equal(compared.status, 0, compared.stdout);
    // Only the profile has a value for these two.
    const { 'environmentvariable x_Undefined value': _profileOnly, ...expected } = DIFFERENCES;
    assert.deepEqual(results(compared), { ...expected, 'environmentvariable x_ServiceUrl value': 'hosted-only' });
    assert.ok(compared.report.comparisons[0].counts.equal > 0);
  });

// @test-kind security: a capture sends nothing but GET requests to the Web API of the one organisation
test('a capture sends GET requests only and changes nothing in the sources', async (t) => {
  const { capture, reference, file } = await site(t);
  const sources = () => filesBelow(file('portal')).map((name) => [name, read(name)]);
  const before = sources();
  await capture();
  assert.ok(reference.requests.length > 5);
  for (const { method, path: address } of reference.requests) {
    assert.equal(method, 'GET');
    assert.ok(address.startsWith('/api/data/v9.2/') && !address.includes('$batch'), address);
  }
  assert.deepEqual(sources(), before);
});

// @test-kind security: an environment that holds real data is refused before any request, whichever environment names it
test('a caution environment is refused by its setting, its address and the address of the website', async (t) => {
  const real = { url: 'https://real.example.com', caution: true };
  const own = await site(t, { environments: { dev: real } });
  await assert.rejects(own.capture(), { code: 'caution_environment', message: /contoso\/dev/ });
  assert.deepEqual(own.reference.requests, []);

  const same = await site(t, { environments: { dev: 'https://real.example.com', live: real } });
  await assert.rejects(same.capture(), { code: 'caution_environment', message: /contoso\/live/ });
  assert.deepEqual(same.reference.requests, []);

  const behind = await site(t, {
    environments: { dev: 'https://dev.example.com', live: real },
    domain: 'real.example.com',
  });
  await assert.rejects(behind.capture(), { code: 'caution_environment' });
  assert.equal(fs.existsSync(behind.file('.paqvilo/hosted-configuration/contoso/dev.json')), false);
});

// @test-kind security: a sign-in page, a redirect and a next page elsewhere are never stored or followed
test('a sign-in answer and a foreign next page end the capture without a file', async (t) => {
  const html = { 'content-type': 'text/html' };
  const cases = [
    [() => [302, { location: 'https://login.example.com/?secret=1' }, ''], 'sign_in_required'],
    [() => [401, {}, ''], 'sign_in_required'],
    [() => [200, html, '<!DOCTYPE html><title>Sign in</title>'], 'sign_in_required'],
    [
      (url) =>
        url.pathname.endsWith('adx_contentsnippets')
          ? [
              200,
              { 'content-type': 'application/json' },
              '{"value":[],"@odata.nextLink":"https://other.example.com/api/data/v9.2/x"}',
            ]
          : null,
      'unexpected_address',
    ],
  ];
  for (const [answer, code] of cases) {
    const { capture, file } = await site(t, { answer });
    await assert.rejects(capture(), { code });
    assert.equal(fs.existsSync(file('.paqvilo/hosted-configuration/contoso/dev.json')), false);
  }
});

// @test-kind security: no secret, cookie or e-mail address reaches a file or the output of the commands
test('secrets are compared by a keyed hash and stand in no capture, report, draft or output', async (t) => {
  const { capture, compare, file, hosted } = await site(t);
  const { file: stored } = await capture();
  const drafted = await compare('--env', 'dev', '--draft', file('drafts/dev.yml'), '--report', file('drafts/dev.md'));
  const inJson = await compare('--env', 'dev', '--report', file('drafts/dev.json'));
  const text = await hosted('mirage', 'compare-hosted', '--env', 'dev');
  const written = [...filesBelow(file('.paqvilo')), ...filesBelow(file('drafts'))].map((name) => read(name));
  for (const content of [...written, drafted.stdout, inJson.stdout, text.stdout])
    for (const secret of [...SECRETS, 'reader@example.com']) assert.ok(!content.includes(secret));
  const setting = JSON.parse(read(stored)).records.sitesetting.find(({ name }) => name.endsWith('ClientSecret'));
  assert.deepEqual(Object.keys(setting.values.value), ['secret', 'hash']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(stored).mode & 0o077, 0);
  assert.match(read(file('drafts/dev.yml')), /FILL IN from your own vault: Authentication\S+ClientSecret: <secret>/);
  assert.deepEqual(
    drafted.report.draft.left.filter(({ secret }) => secret).map(({ name }) => name),
    ['Authentication/OpenIdConnect/Sample/ClientSecret', 'x_ApiKey'],
  );
});

test('equal secrets are equal, and a missing hash key makes them unreadable instead of different', async (t) => {
  const hosted = HOSTED.map((row) => (row[1] === id(12) ? [...row.slice(0, 3), { value: LOCAL_SECRET }] : row));
  const { capture, compare, file } = await site(t, { hosted });
  await capture();
  const secretRow = async () =>
    (await compare('--env', 'dev')).report.comparisons[0].rows.find(({ key }) => key.endsWith('ClientSecret')).result;
  assert.equal(await secretRow(), 'equal');
  fs.rmSync(file('.paqvilo/hosted-configuration/hash.key'));
  assert.equal(await secretRow(), 'not-readable');
});

for (const model of ['standard', 'enhanced'])
  test(`the draft from the ${model} model is read by the real reader and gives a runtime the hosted values`, async (t) => {
    const { capture, compare, file, write } = await site(t, { model });
    await capture();
    const { report } = await compare('--env', 'dev', '--draft', file('corrections/dev.yml'));
    const { entries } = await readCorrections({ files: [file('corrections/dev.yml')], root: file('') });
    assert.equal(entries.length, report.draft.added.length);
    for (const entry of entries) {
      assert.equal(entry.purpose, 'matches-live');
      assert.deepEqual(entry.profiles, ['dev']);
      assert.match(entry.evidence, /^\.paqvilo\/hosted-configuration\/contoso\/dev\.json, captured 2/);
    }
    assert.deepEqual(
      entries
        .filter(({ changesAccess }) => changesAccess)
        .map(({ target }) => target.table)
        .toSorted(),
      [
        'sitesetting',
        'sitesetting',
        'tablepermission',
        'tablepermission',
        'tablepermission',
        'tablepermission',
        'webrole',
      ],
    );
    assert.deepEqual(report.draft.access.map(({ name }) => name).toSorted(), [
      'Search/Enabled',
      'Webapi/x_order/fields',
      'tablepermission Orders entitypermission_webrole',
      'tablepermission Orders entitypermission_webrole',
      'tablepermission Orders entitypermission_webrole',
      'tablepermission Orders write',
      'webrole Hosted Role',
    ]);

    // Registered by hand, as the header says, the same differences are corrected.
    const catalogue = JSON.parse(read(file('paqvilo.config.yml')));
    catalogue.sites.contoso.mirage.corrections = ['corrections/dev.yml'];
    write('paqvilo.config.yml', catalogue);
    const after = await compare('--env', 'dev');
    const { counts } = after.report.comparisons[0];
    assert.equal(counts.corrected, entries.length);

    // An entry that no longer fits the source, or that the switch leaves out, corrects nothing here either.
    const banner = ({ target }) => target.contentsnippet === 'Orders/Banner';
    const draft = YAML.parse(read(file('corrections/dev.yml')));
    const stale = draft.corrections.map((entry) => (banner(entry) ? { ...entry, expect: 'something else' } : entry));
    write('corrections/stale.yml', { corrections: stale });
    catalogue.sites.contoso.mirage.corrections = ['corrections/stale.yml'];
    write('paqvilo.config.yml', catalogue);
    const [comparison] = (await compare('--env', 'dev')).report.comparisons;
    assert.equal(comparison.counts.corrected, entries.length - 1);
    const open = comparison.rows.find(({ key, result }) => key === 'Orders/Banner' && result === 'differs');
    assert.equal(open.correction, undefined);
    assert.deepEqual(open.target, { contentsnippet: 'Orders/Banner' });
    const simulator = await createSimulator({
      sourceDir: file('portal'),
      stateFile: file('state/state.json'),
      solutionRoots: [file('solution')],
      deploymentProfiles: {
        default: 'dev',
        profiles: { dev: { pages: file('portal/deployment-profiles/dev.deployment.yml') } },
      },
      corrections: { files: [file('corrections/dev.yml')], root: file('') },
      port: 0,
    });
    try {
      const value = (kind, name, field) =>
        portalField(
          simulator.portal.records.find((record) => record.kind === kind && record.name === name),
          field,
        );
      assert.equal(value('contentsnippet', 'Orders/Banner', 'value'), 'Hosted banner');
      assert.equal(value('contentsnippet', 'Orders/Long', 'value'), LONG_TEXT);
      assert.equal(value('contentsnippet', 'Orders/HostedOnly', 'value'), 'Only hosted');
      assert.equal(value('contentsnippet', 'Orders/Retired', 'statecode'), 1);
      assert.equal(value('contentsnippet', 'Orders/LocalOnly', 'statecode'), 1);
      assert.equal(String(value('sitesetting', 'Search/Enabled', 'value')), 'true');
      // The page of the hosted marker is not in the export, so the draft leaves the marker as it is.
      assert.equal(value('sitemarker', 'Start', 'pageid'), HOME);
      const marker = report.draft.left.find(({ name }) => name.includes('Start'));
      assert.match(marker.why, /^it names the webpage .*, which the export does not have$/);
      assert.equal(value('webtemplate', 'Header', 'source'), '<header>Hosted</header>\n<p>Two lines</p>');
      const permission = simulator.portal.records.find((record) => record.kind === 'tablepermission');
      assert.equal(portalField(permission, 'write'), true);
      assert.deepEqual([portalField(permission, 'entitypermission_webrole')].flat().toSorted(), [id(30), id(32)]);
      assert.equal(simulator.portal.records.find((record) => record.id === id(32)).name, 'Hosted Role');
    } finally {
      await simulator.close();
    }
    const declared = entries.find(({ target }) => target.record === 'x_HostedOnly');
    assert.deepEqual([declared.change, declared.create.value], ['create', 'hosted']);
    const variables = applyVariableCorrections(
      {
        entries: entries.filter(({ change }) => change === 'set'),
        apply: 'all',
        profile: 'dev',
        profileConfig: { profiles: { dev: {} } },
        borrowed: new Map(),
      },
      { environmentVariables: { x_ServiceUrl: 'https://local.example.com/api' } },
      [{ schemaName: 'x_ServiceUrl' }],
    );
    assert.equal(variables.environmentVariables.x_ServiceUrl, 'https://hosted.example.com/api');
  });

test('a draft made again keeps edited entries, adds new ones and names those that are no longer needed', async (t) => {
  const { capture, compare, file, write } = await site(t);
  await capture();
  const draft = file('drafts/dev.yml');
  const first = await compare('--env', 'dev', '--draft', draft);
  const again = await compare('--env', 'dev', '--draft', draft);
  assert.deepEqual(again.report.draft.added, []);
  assert.equal(again.report.draft.kept.length, first.report.draft.added.length);

  const isBanner = (entry) => entry.target.contentsnippet === 'Orders/Banner';
  const document = YAML.parse(read(draft));
  const edited = document.corrections.find(isBanner);
  edited.reason = 'Reviewed: the banner of the summer.';
  edited.set = 'Reviewed banner';
  const dropped = document.corrections.find((entry) => entry.target.sitesetting === 'Search/Enabled');
  document.corrections = document.corrections.filter((entry) => entry !== dropped);
  write('drafts/dev.yml', `# My own note\n${YAML.stringify(document)}`);
  // The long text is fixed in the export.
  write(
    'portal/content-snippets/fixed.contentsnippet.yml',
    `adx_contentsnippetid: ${id(6)}\nadx_name: Orders/Long\nadx_value: ${LONG_TEXT}\n`,
  );
  fs.rmSync(file(`portal/content-snippets/${id(6)}.contentsnippet.yml`));
  const { report } = await compare('--env', 'dev', '--draft', draft);
  assert.deepEqual(report.draft.added, [dropped.id], 'the same ID as before');
  assert.equal(report.draft.resolved.length, 1);
  assert.match(report.draft.resolved[0], /^hosted-dev-orders-long-[0-9a-f]{16}$/);
  assert.match(read(draft), /# My own note/);
  assert.deepEqual(YAML.parse(read(draft)).corrections.find(isBanner), edited);
  assert.throws(() => hostedDraft([], { existing: 'other: 1\n', evidenceOf: () => '' }), { code: 'invalid_argument' });
});

test('a stale capture is an error and gives no draft, and --max-age sets the limit', async (t) => {
  const { capture, compare, file, hosted } = await site(t);
  await capture({ now: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000) });
  const stale = await compare('--env', 'dev');
  assert.equal(stale.status, 1);
  assert.equal(stale.report.comparisons[0].findings[0].code, 'HOSTED_CAPTURE_STALE');
  const refused = await compare('--env', 'dev', '--draft', file('draft.yml'));
  assert.equal(refused.status, 1);
  assert.equal(fs.existsSync(file('draft.yml')), false);
  assert.equal((await compare('--env', 'dev', '--max-age', '30')).status, 0);
  const doctor = await hosted('lense', 'doctor', '--mirage', '--site', 'contoso');
  assert.match(
    doctor.stdout,
    /hosted configuration: dev captured, 10 days old \(stale\), 20 differences; test never captured/,
  );
});

test('a profile without a capture is reported as not compared, and --fail-on counts the differences', async (t) => {
  const { capture, compare, hosted } = await site(t);
  const none = await compare();
  assert.equal(none.status, 1, 'nothing at all was compared');
  assert.match(
    (await hosted('lense', 'doctor', '--mirage', '--site', 'contoso')).stdout,
    /hosted configuration: never captured/,
  );
  await capture();
  const { status, report } = await compare();
  assert.equal(status, 0);
  const [dev, other] = report.comparisons;
  assert.deepEqual([dev.profile, dev.compared, other.profile, other.compared], ['dev', true, 'test', false]);
  assert.equal(other.counts, null);
  assert.equal(other.findings[0].code, 'HOSTED_CAPTURE_MISSING');
  const failing = await compare('--env', 'dev', '--fail-on', 'warning');
  assert.equal(failing.status, 1);
  assert.equal(failing.report.failOn.findings, 20);
  assert.equal((await compare('--env', 'dev', '--fail-on', 'error')).status, 0);
  const crossed = await compare('--env', 'dev', '--profiles', 'test');
  assert.equal(crossed.report.comparisons[0].profile, 'test');
});

test('texts in several languages are compared and corrected by language', async (t) => {
  const greeting = (key, language, value) => [
    'contentsnippet',
    key,
    'Orders/Greeting',
    { value, contentsnippetlanguageid: language },
  ];
  const [english, french, german] = [id(30), id(31), id(32)];
  const { capture, compare, file, write, hosted } = await site(t, {
    hosted: [
      greeting(id(40), english, 'Hello from the hosted site'),
      // Another ID than in the export: found by its name and language.
      greeting(id(49), french, 'Bonjour du site'),
      greeting(id(42), german, 'Hallo'),
    ],
  });
  write(
    'portal/websitelanguage.yml',
    [
      [english, 'English'],
      [french, 'French - France'],
      [german, 'German - Germany'],
    ]
      .map(([key, name]) => `- adx_websitelanguageid: ${key}\n  adx_name: ${name}\n`)
      .join(''),
  );
  for (const [key, language, value] of [
    [id(40), english, 'Hello'],
    [id(41), french, 'Bonjour'],
  ])
    write(
      `portal/content-snippets/${key}.contentsnippet.yml`,
      `adx_contentsnippetid: ${key}\nadx_name: Orders/Greeting\nadx_value: ${value}\nadx_contentsnippetlanguageid: ${language}\n`,
    );
  await capture();
  const { report } = await compare('--env', 'dev', '--draft', file('dev.yml'));
  const { corrections } = YAML.parse(read(file('dev.yml')));
  // The report shows the target that the draft states.
  const shown = report.comparisons[0].rows.filter(({ key, target }) => key === 'Orders/Greeting' && target);
  assert.deepEqual(shown.map(({ target }) => target.language).toSorted(), ['de-DE', 'en-US', 'fr-FR']);
  const { stdout } = await hosted('mirage', 'compare-hosted', '--env', 'dev');
  assert.match(stdout, /\{ contentsnippet: Orders\/Greeting, language: en-US \}: /);
  const greetings = corrections.filter(({ target }) => target.contentsnippet === 'Orders/Greeting');
  assert.deepEqual(greetings.map(({ target, set, create }) => [target.language, set ?? create.value]).toSorted(), [
    ['de-DE', 'Hallo'],
    ['en-US', 'Hello from the hosted site'],
    ['fr-FR', 'Bonjour du site'],
  ]);
  const catalogue = JSON.parse(read(file('paqvilo.config.yml')));
  catalogue.sites.contoso.mirage.corrections = ['dev.yml'];
  write('paqvilo.config.yml', catalogue);
  const listed = JSON.parse((await hosted('mirage', 'corrections', '--json')).stdout);
  assert.equal(listed.entries.length, corrections.length);
  assert.deepEqual([...new Set(listed.entries.map(({ status }) => status))], ['applied']);
});

// @test-kind security: every drafted entry that the corrections count as a change of access says so
test('a page in one language and a variable behind an access setting are drafted as changes of access', async (t) => {
  const bound = { source: 1, envvar_schema: 'x_ServiceUrl' };
  const { capture, compare, file, write, hosted } = await site(t, {
    hosted: [...HOSTED, ['sitesetting', id(60), 'Webapi/x_item/fields', bound]],
  });
  const rows = read(file('portal/sitesetting.yml'));
  write(
    'portal/sitesetting.yml',
    `${rows}- adx_sitesettingid: ${id(60)}\n  adx_name: Webapi/x_item/fields\n  adx_source: 1\n  adx_envvar_schema: x_ServiceUrl\n`,
  );
  write('portal/websitelanguage.yml', `- adx_websitelanguageid: ${id(30)}\n  adx_name: English\n`);
  write(
    'portal/web-pages/home/content-pages/Home.en-US.webpage.yml',
    `adx_webpageid: ${id(61)}\nadx_name: Home\nadx_isroot: false\nadx_rootwebpageid: ${HOME}\nadx_webpagelanguageid: ${id(30)}\n`,
  );
  await capture();
  const { report } = await compare('--env', 'dev', '--draft', file('dev.yml'));
  const access = report.draft.access.map(({ name }) => name);
  assert.ok(access.includes('webpage Home [en-US]') && access.includes('x_ServiceUrl'), access.join());
  const catalogue = JSON.parse(read(file('paqvilo.config.yml')));
  catalogue.sites.contoso.mirage.corrections = ['dev.yml'];
  write('paqvilo.config.yml', catalogue);
  const listed = JSON.parse((await hosted('mirage', 'corrections', '--json')).stdout);
  const { status } = listed.entries.find(({ target }) => target.record === 'x_HostedOnly');
  assert.equal(status, 'applied', 'a variable that nothing here defines is declared');
  assert.deepEqual(
    [...new Set(listed.entries?.map(({ status }) => status))],
    ['applied'],
    JSON.stringify(listed.error),
  );
});

test('an empty list is not readable, so nothing is drafted to switch the local records off', async (t) => {
  const { capture, compare, file } = await site(t, {
    depth: null,
    hosted: HOSTED.filter(([kind]) => kind !== 'contentsnippet'),
  });
  await capture();
  const { report } = await compare('--env', 'dev', '--draft', file('dev.yml'));
  const snippets = report.comparisons[0].rows.filter(({ kind }) => kind === 'contentsnippet');
  assert.ok(snippets.length && snippets.every(({ result }) => result === 'not-readable'));
  assert.ok(!read(file('dev.yml')).includes('contentsnippet:'));
});

for (const model of ['standard', 'enhanced'])
  test(`web roles of the ${model} model are compared one by one, whatever their order`, async (t) => {
    const { capture, compare, file } = await site(t, { model });
    await capture();
    const { report } = await compare('--env', 'dev', '--draft', file('drafts/dev.yml'), '--report', file('dev.md'));
    const rows = report.comparisons[0].rows.filter(({ field }) => field === 'entitypermission_webrole');
    assert.deepEqual(
      rows.map(({ result, local, hosted }) => [result, local.value ?? null, hosted.value ?? null]).toSorted(),
      [
        ['hosted-only', null, 'Hosted Role'],
        ['hosted-only', null, 'Readers'],
        ['local-only', 'Editors', null],
      ],
    );
    const { corrections } = YAML.parse(read(file('drafts/dev.yml')));
    const drafted = corrections.filter(({ field }) => field === 'entitypermission_webrole');
    assert.deepEqual(
      drafted.map(({ include, exclude, changesAccess }) => ({ include, exclude, changesAccess })),
      [
        { include: ['Readers'], exclude: undefined, changesAccess: true },
        { include: undefined, exclude: ['Editors'], changesAccess: true },
        { include: [id(32)], exclude: undefined, changesAccess: true },
      ],
    );
    // A role that the export lacks is created first, and named by its ID.
    const role = corrections.findIndex(({ target }) => target.webrole === 'Hosted Role');
    assert.equal(corrections[role].create.id, id(32));
    assert.ok(role < corrections.findIndex(({ include }) => include?.includes(id(32))));
    const owner = read(file('dev.md'));
    assert.match(owner, /Assign Readers to tablepermission Orders/);
    assert.match(owner, /Remove Editors from tablepermission Orders/);
  });

test('the same roles in another order are equal', async (t) => {
  const hosted = HOSTED.map(([kind, key, name, fields, ...rest]) => [
    kind,
    key,
    name,
    fields[ROLES] ? { ...fields, [ROLES]: [id(31), id(30)] } : fields,
    ...rest,
  ]);
  const { capture, compare, write } = await site(t, { hosted });
  write(
    'portal/table-permissions/Orders.tablepermission.yml',
    `adx_entitypermissionid: ${id(18)}\nadx_entityname: Orders\nadx_entitylogicalname: x_order\nadx_scope: 756150000\nadx_read: true\nadx_write: true\nadx_entitypermission_webrole:\n- ${id(30)}\n- ${id(31)}\n`,
  );
  await capture();
  const { report } = await compare('--env', 'dev');
  const rows = report.comparisons[0].rows.filter(({ field }) => field === 'entitypermission_webrole');
  assert.deepEqual(
    rows.map(({ result }) => result),
    ['equal'],
  );
});

test('a declared variable without a local value is named once and left to compare-profiles', async (t) => {
  const { capture, compare } = await site(t);
  await capture();
  const [comparison] = (await compare('--env', 'dev')).report.comparisons;
  assert.deepEqual(comparison.undefinedVariables, ['x_ApiKey']);
  assert.ok(comparison.findings.every(({ code }) => code !== 'ENVIRONMENT_VARIABLE_UNDEFINED'));
});

test('every page of a list is read', async (t) => {
  const { capture, compare } = await site(t, {
    answer: (url, body) => {
      if (!url.pathname.endsWith('adx_contentsnippets')) return null;
      const second = url.searchParams.has('$skiptoken');
      const next = new URL(url);
      next.searchParams.set('$skiptoken', '2');
      const part = second
        ? { value: body.value.slice(2) }
        : {
            value: body.value.slice(0, 2),
            '@odata.nextLink': `/api/data/v9.2/${next.pathname.split('/').at(-1)}${next.search}`,
          };
      return [200, { 'content-type': 'application/json' }, JSON.stringify(part)];
    },
  });
  await capture();
  assert.deepEqual(results(await compare('--env', 'dev')), DIFFERENCES);
});

test('a table that the person may not read is not readable, never equal', async (t) => {
  const { capture, compare } = await site(t, {
    answer: (url) =>
      url.pathname.endsWith('adx_entitypermissions') ? [403, { 'content-type': 'application/json' }, '{}'] : null,
  });
  const taken = await capture();
  assert.match(taken.capture.notReadable.tablepermission, /may not read/);
  const { report } = await compare('--env', 'dev');
  const rows = report.comparisons[0].rows.filter(({ kind }) => kind === 'tablepermission');
  assert.ok(rows.length && rows.every(({ result }) => result === 'not-readable'));
  assert.ok(report.comparisons[0].findings.some(({ code }) => code === 'HOSTED_VALUE_NOT_READABLE'));
});

test('the report for the owner says for each difference what to change and where', async (t) => {
  const { capture, compare, file } = await site(t);
  await capture();
  await compare('--env', 'dev', '--report', file('owner.md'));
  const text = read(file('owner.md'));
  assert.match(text, /### Orders\/Banner\n\nSet Orders\/Banner in the profile dev to the hosted value\./);
  assert.match(text, /- File: deployment-profiles\/dev\.deployment\.yml/);
  assert.match(text, /Profile banner/);
  assert.match(text, /Hosted banner/);
  assert.match(text, /### x_ServiceUrl[^#]*- File: settings\/dev\.json/);
});

// @test-kind security: the outputs never replace a source, a profile or a corrections file in use, and the address is one HTTPS origin
test('outputs stay out of the sources, and the organisation is an HTTPS origin', async (t) => {
  const { capture, compare, file } = await site(t);
  await capture();
  const profile = read(file('settings/dev.json'));
  for (const target of ['portal/draft.yml', 'paqvilo.config.yml'])
    assert.equal((await compare('--env', 'dev', '--draft', file(target))).status, 1);
  assert.equal((await compare('--env', 'dev', '--report', file('settings/dev.json'))).status, 1);
  assert.equal(read(file('settings/dev.json')), profile);
  for (const address of [
    'http://contoso.example',
    'https://contoso.example/x',
    'https://user:x@contoso.example',
    'nothing',
  ])
    assert.throws(() => organisationOrigin(address), { code: 'invalid_argument' });
});
