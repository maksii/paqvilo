// @test-kind contract: paqvilo mirage compare-profiles, its report in doctor and inspect, and the corrections it suggests (mirage/docs/deployment-profiles.md, "Compare the profiles")
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { readCorrections } from '../lib/corrections.mjs';
import { contosoCatalogue, smallPortal } from '../../test/helpers/small-portal.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const patches = (tables) =>
  Object.fromEntries(
    Object.entries(tables).map(([table, records]) => [
      table,
      Object.entries(records).map(([id, fields]) => ({ [`${table}id`]: id, ...fields })),
    ]),
  );
const variables = (values) => ({
  EnvironmentVariables: Object.entries(values).map(([SchemaName, Value]) => ({ SchemaName, Value })),
});
const definition = (name, type = 100000000) =>
  `<environmentvariabledefinition schemaname="${name}"><displayname default="${name}"/><type>${type}</type></environmentvariabledefinition>`;
const EXPORTED_FIELDS = 'x_name,x_ordernumber';
const DEV_URL = 'https://dev.example.com/api';
const TEST_URL = 'https://prod-12.example.com/api';
const DEV_KEY = 'invented-dev-key-000001';
const TEST_KEY = 'invented-test-key-00002';

/** Three profiles that drift apart in every way the comparison reports. */
function drifting(t, { differs = ['Site/Telemetry/Key'], profiles = {}, mirage = {} } = {}) {
  const pages = (name) => ({ source: `deployment-profiles/${name}.deployment.yml` });
  const portal = smallPortal(t, {
    catalogue: contosoCatalogue({
      port: 0,
      solutionRoots: ['solution'],
      deploymentProfiles: {
        default: 'dev',
        differs,
        profiles: {
          dev: { pages: pages('dev'), environmentVariables: 'settings/dev.json' },
          test: { pages: pages('test'), environmentVariables: 'settings/test.json' },
          staging: { pages: pages('staging') },
          ...profiles,
        },
      },
      ...mirage,
    }),
  });
  const { write } = portal;
  const snippet = (id, name, value) =>
    write(
      `portal/content-snippets/${id}.contentsnippet.yml`,
      `adx_contentsnippetid: ${id}\nadx_name: ${name}\nadx_value: ${value}\n`,
    );
  snippet('newform', 'Orders/NewFormEnabled', 'true');
  snippet('dialog', 'Site/SignIn/DialogEnabled', 'false');
  snippet('same', 'Orders/Same', 'Unchanged text');
  write(
    'portal/sitesetting.yml',
    [
      ['telemetry', 'Site/Telemetry/Key', '""'],
      ['fields', 'Webapi/x_order/fields', EXPORTED_FIELDS],
    ]
      .map(([id, name, value]) => `- adx_sitesettingid: ${id}\n  adx_name: ${name}\n  adx_value: ${value}\n`)
      .join(''),
  );
  write(
    'portal/web-files/theme.css.webfile.yml',
    'adx_webfileid: theme\nadx_name: theme.css\nadx_partialurl: theme.css\nadx_parentpageid: 44444444-4444-4444-8444-444444444444\n',
  );
  write('portal/web-files/theme.css', 'body{}');
  write(
    'solution/Other/Solution.xml',
    '<ImportExportXml><SolutionManifest><UniqueName>Sample</UniqueName></SolutionManifest></ImportExportXml>',
  );
  for (const name of ['x_ServiceUrl', 'x_Pages'])
    write(`solution/environmentvariabledefinitions/${name}/environmentvariabledefinition.xml`, definition(name));
  write('settings/dev.json', variables({ x_ServiceUrl: DEV_URL, x_Pages: '10' }));
  write('settings/test.json', variables({ x_ServiceUrl: TEST_URL, x_Pages: '20' }));
  const profile = (name, tables) => write(`portal/deployment-profiles/${name}.deployment.yml`, patches(tables));
  profile('dev', {
    adx_contentsnippet: { newform: { adx_value: 'false' } },
    adx_sitesetting: { telemetry: { adx_value: DEV_KEY }, gone: { adx_name: 'Sample/Gone', adx_value: '1' } },
    adx_webfile: { theme: { statecode: 1 } },
  });
  profile('test', {
    adx_contentsnippet: {
      newform: { adx_value: 'true' },
      dialog: { adx_name: 'Site/SignIn/Dialog', adx_value: 'true' },
    },
    adx_sitesetting: { telemetry: { adx_value: TEST_KEY }, fields: { adx_value: 'x_name,x_orderdate' } },
  });
  profile('staging', { adx_contentsnippet: { dialog: { adx_value: 'true' } } });
  const command = async (...args) => {
    const result = await portal.hosted('mirage', 'compare-profiles', ...args);
    return { ...result, report: args.includes('--json') ? JSON.parse(result.stdout) : null };
  };
  const rowOf = (report, key, field) =>
    report.rows.find((row) => row.key === key && (field === undefined || row.field === field));
  return { ...portal, profile, command, rowOf };
}

/** The profiles above, and staging sets both variables too, so that only their values differ. */
function withStagingVariables(t, differs) {
  const pages = { source: 'deployment-profiles/staging.deployment.yml' };
  const portal = drifting(t, {
    differs,
    profiles: { staging: { pages, environmentVariables: 'settings/staging.json' } },
  });
  portal.write('settings/staging.json', variables({ x_ServiceUrl: 'https://staging.example.com/api', x_Pages: '30' }));
  return portal;
}

const codes = (report, severity) =>
  report.findings
    .filter((finding) => finding.severity === severity)
    .map(({ code, key, profiles }) => [code, key, profiles]);

test('the six findings have the severities of the documentation, and an absent record fails the command', async (t) => {
  const { command, write } = drifting(t);
  write('portal/deployment-profiles/old.deployment.yml', '{}');
  const { status, report } = await command('--json');
  assert.equal(status, 1);
  assert.equal(report.ok, false);
  assert.deepEqual(codes(report, 'error'), [['PROFILE_RECORD_ABSENT', 'Sample/Gone', ['dev']]]);
  const all = ['dev', 'test', 'staging'];
  assert.deepEqual(codes(report, 'warning').toSorted(), [
    ['PROFILE_NAME_DIFFERS', 'Site/SignIn/DialogEnabled', ['test']],
    ['PROFILE_VALUES_DIFFER', 'Orders/NewFormEnabled', all],
    ['PROFILE_VALUES_DIFFER', 'Site/SignIn/DialogEnabled', all],
    ['PROFILE_VALUES_DIFFER', 'Webapi/x_order/fields', all],
    ['PROFILE_VALUES_DIFFER', 'theme.css', all],
    ['PROFILE_VALUES_DIFFER', 'x_Pages', all],
    ['PROFILE_VALUES_DIFFER', 'x_ServiceUrl', all],
    ['PROFILE_VARIABLE_MISSING', 'x_Pages', ['staging']],
    ['PROFILE_VARIABLE_MISSING', 'x_ServiceUrl', ['staging']],
  ]);
  assert.deepEqual(codes(report, 'info'), [
    ['PROFILE_VALUE_REDUNDANT', 'Orders/NewFormEnabled', ['test']],
    ['PROFILE_FILE_NOT_REGISTERED', 'old', []],
  ]);
  assert.equal(report.counts.unexplained, 6);
  assert.equal(report.counts.intended, 1);
});

test('the JSON report has every key with the source and the shown value of each profile', async (t) => {
  const { command, rowOf } = drifting(t);
  const { report } = await command('--json');
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.command, 'compare-profiles');
  assert.deepEqual(report.profiles, [
    { id: 'dev', compared: true },
    { id: 'test', compared: true },
    { id: 'staging', compared: true },
  ]);
  assert.deepEqual(rowOf(report, 'Orders/NewFormEnabled'), {
    key: 'Orders/NewFormEnabled',
    kind: 'contentsnippet',
    recordId: 'newform',
    field: 'value',
    target: { contentsnippet: 'Orders/NewFormEnabled' },
    result: 'differs',
    export: { state: 'shown', value: 'true' },
    profiles: {
      dev: { from: 'profile', state: 'shown', value: 'false' },
      test: { from: 'profile', state: 'shown', value: 'true' },
      staging: { from: 'export', state: 'shown', value: 'true' },
    },
  });
  assert.equal(rowOf(report, 'Orders/Same').result, 'equal');
  assert.deepEqual(rowOf(report, 'theme.css', 'statecode').profiles.dev, {
    from: 'profile',
    state: 'shown',
    value: 'inactive',
  });
  const url = rowOf(report, 'x_ServiceUrl');
  assert.equal(url.defined, true);
  assert.deepEqual(url.export, { state: 'missing' });
  assert.deepEqual(url.profiles.staging, { from: 'export', state: 'missing' });
  assert.deepEqual([url.profiles.dev.value, url.profiles.test.value], ['A', 'B']);
  assert.equal(rowOf(report, 'x_Pages').profiles.dev.value, '10');
});

test('addresses, texts and secrets are printed as letters, and equal letters are equal values', async (t) => {
  const { command, profile, rowOf } = drifting(t);
  profile('staging', { adx_sitesetting: { telemetry: { adx_value: DEV_KEY } } });
  const outputs = [await command('--json'), await command(), await command('--suggest', 'dev=test')];
  for (const { stdout, stderr } of outputs)
    for (const value of [DEV_KEY, TEST_KEY, DEV_URL, TEST_URL, 'prod-12', 'x_orderdate', 'Unchanged text'])
      assert.equal((stdout + stderr).includes(value), false, value);
  const { profiles } = rowOf(outputs[0].report, 'Site/Telemetry/Key');
  assert.deepEqual([profiles.dev.value, profiles.test.value, profiles.staging.value], ['A', 'B', 'A']);
});

test('a short value of a secret-looking setting or a Secret variable stays a letter', async (t) => {
  const { command, profile, write, rowOf } = drifting(t);
  write('portal/sitesetting.yml', '- adx_sitesettingid: pin\n  adx_name: Sample/ClientSecret\n  adx_value: blue\n');
  profile('dev', { adx_sitesetting: { pin: { adx_value: 'green' } } });
  write(
    'solution/environmentvariabledefinitions/x_Vault/environmentvariabledefinition.xml',
    definition('x_Vault', 100000005),
  );
  write('settings/dev.json', variables({ x_Vault: 'abc' }));
  const { stdout, report } = await command('--json');
  assert.equal(rowOf(report, 'Sample/ClientSecret').profiles.dev.state, 'hidden');
  assert.equal(rowOf(report, 'x_Vault').profiles.dev.state, 'hidden');
  assert.doesNotMatch(stdout, /"(?:blue|green|abc)"/);
});

test('the text lists the differing keys only and marks the intended ones', async (t) => {
  const { command } = drifting(t);
  const { status, stdout } = await command();
  assert.equal(status, 1);
  assert.match(stdout, /^Orders\/NewFormEnabled +export true +dev false +test true +staging \(export\)$/m);
  assert.match(stdout, /^x_ServiceUrl +export missing +dev A +test B +staging missing$/m);
  assert.match(stdout, /^Site\/Telemetry\/Key .*\(intended\)$/m);
  assert.match(stdout, /^webfile theme\.css state +export active +dev inactive/m);
  assert.doesNotMatch(stdout, /Orders\/Same/);
  assert.match(stdout, /^ERROR \[PROFILE_RECORD_ABSENT\] dev names adx_sitesetting Sample\/Gone/m);
  assert.match(stdout, /\d+ keys: \d+ equal, 6 unexplained differences, 1 intended\./);
});

test('differs explains the listed keys by name or by kind and name; the rest stay visible', async (t) => {
  const { command, rowOf } = withStagingVariables(t, ['x_serviceurl', 'contentsnippet:Orders/NewFormEnabled']);
  const { report } = await command('--json');
  assert.equal(rowOf(report, 'x_ServiceUrl').intended, true);
  assert.equal(rowOf(report, 'Orders/NewFormEnabled').intended, true);
  assert.equal(rowOf(report, 'Site/Telemetry/Key').intended, undefined);
  assert.equal(
    report.findings.some(({ severity, key }) => severity === 'warning' && key === 'x_ServiceUrl'),
    false,
  );
});

test('--profiles selects, a comparison without an error exits 0, and unknown profiles are refused', async (t) => {
  const { command } = drifting(t);
  const { status, report } = await command('--profiles', 'test,staging', '--json');
  assert.equal(status, 0);
  assert.equal(report.ok, true);
  assert.deepEqual(
    report.profiles.map(({ id }) => id),
    ['test', 'staging'],
  );
  const unknown = await command('--profiles', 'tets', '--json');
  assert.equal(unknown.status, 1);
  assert.match(unknown.report.error.message, /Unknown deployment profile 'tets' in --profiles\. Close matches: test\./);
  for (const args of [
    ['--suggest', 'dev'],
    ['--suggest', 'dev=dev'],
    ['--suggest', 'dev=live'],
    ['--suggest', 'dev=test', '--exported'],
    ['--portal', 'one'],
    ['--project', 'project.yml', '--site', 'contoso'],
  ])
    assert.equal((await command(...args)).status, 1, args.join(' '));
});

test('--exported compares the profile files that nobody registered, also without configured profiles', async (t) => {
  const { command, profile, rowOf, write } = drifting(t);
  profile('old', { adx_contentsnippet: { dialog: { adx_value: 'yes' } } });
  const { report } = await command('--profiles', 'staging', '--exported', '--json');
  assert.deepEqual(report.profiles, [
    { id: 'staging', compared: true },
    { id: 'exported:old', exported: true, compared: true },
  ]);
  assert.equal(rowOf(report, 'Site/SignIn/DialogEnabled').profiles['exported:old'].value, 'yes');

  write('paqvilo.config.yml', contosoCatalogue({ port: 0 }));
  const none = await command('--json');
  assert.equal(none.status, 1);
  assert.match(none.report.error.message, /configures no deployment profiles\. --exported compares/);
  const exported = await command('--exported', '--json');
  assert.deepEqual(
    exported.report.profiles.map(({ id }) => id),
    ['exported:dev', 'exported:old', 'exported:staging', 'exported:test'],
  );
});

test('a profile that cannot be loaded is reported and left out; the others are compared', async (t) => {
  const { command, write } = drifting(t);
  write('settings/dev.json', '{ "EnvironmentVariables": 1 }');
  const { status, report } = await command('--json');
  assert.equal(status, 1);
  assert.equal(report.profiles[0].compared, false);
  assert.match(report.profiles[0].error, /EnvironmentVariables/);
  assert.deepEqual(Object.keys(report.rows[0].profiles), ['test', 'staging']);
});

test('other fields, side files, web file content and records of any kind that a profile patches are compared', async (t) => {
  const { command, profile, write, rowOf } = drifting(t);
  write('portal/web-templates/Main.webtemplate.yml', 'adx_webtemplateid: main\nadx_name: Main\n');
  write('portal/web-templates/Main.webtemplate.source.html', '<p>Exported</p>\r\n');
  write('portal/weblinksets/Menu.weblinkset.yml', 'adx_weblinksetid: menu\nadx_name: Menu\nadx_title: Exported\n');
  write('portal/deployment-profiles/files/theme.css', 'body{}');
  profile('dev', {
    adx_webtemplate: { main: { adx_source: '<p>Exported</p>\n' } },
    adx_weblinkset: { menu: { adx_title: 'Other' } },
    adx_webfile: { theme: { filecontent: 'files/theme.css' } },
    adx_webpage: { '44444444-4444-4444-8444-444444444444': { adx_title: 'Start here' } },
  });
  profile('test', { adx_webfile: { theme: { filecontent: { text: 'main{}' } } } });
  const { report } = await command('--json');
  assert.equal(rowOf(report, 'Main', 'source').result, 'equal', 'line ends do not matter');
  assert.equal(rowOf(report, 'Menu', 'title').result, 'differs');
  assert.equal(rowOf(report, 'Home', 'title').result, 'differs');
  const content = rowOf(report, 'theme.css', 'filecontent');
  assert.equal(content.export.value, content.profiles.dev.value, 'the same bytes');
  assert.notEqual(content.export.value, content.profiles.test.value);
  assert.ok(report.findings.some(({ code, field }) => code === 'PROFILE_VALUE_REDUNDANT' && field === 'filecontent'));
});

test('a project file is compared like a site, by portal', async (t) => {
  const { command, write } = drifting(t);
  write('project.yml', {
    version: 2,
    solutions: ['solution'],
    portals: [
      { id: 'one', path: 'portal' },
      {
        id: 'two',
        path: 'portal',
        deploymentProfiles: {
          profiles: {
            dev: { environmentVariables: 'settings/dev.json' },
            test: { environmentVariables: 'settings/test.json' },
          },
        },
      },
    ],
  });
  const { status, report } = await command('--project', 'project.yml', '--portal', 'two', '--json');
  assert.equal(status, 0);
  assert.deepEqual(
    report.rows.filter(({ result }) => result === 'differs').map(({ key }) => key),
    ['x_Pages', 'x_ServiceUrl'],
  );
  assert.equal((await command('--project', 'project.yml', '--portal', 'one')).status, 1, 'it has no profiles');
});

test('a profile is compared with the files of the profile it extends', async (t) => {
  const { command, rowOf } = drifting(t, { profiles: { staging: { extends: 'dev' } } });
  const { report } = await command('--profiles', 'dev,staging', '--json');
  assert.deepEqual(report.profiles[1], { id: 'staging', extends: ['dev'], compared: true });
  assert.deepEqual(rowOf(report, 'x_ServiceUrl').profiles.staging, { from: 'profile', state: 'hidden', value: 'A' });
  assert.equal(report.counts.unexplained, 0);
});

test('an exported value that undoes the value of the parent is not called needless', async (t) => {
  const { command } = drifting(t, {
    profiles: { restored: { extends: 'dev', pages: { source: 'deployment-profiles/test.deployment.yml' } } },
  });
  const { report } = await command('--json');
  assert.deepEqual(
    report.findings
      .filter(({ code }) => code === 'PROFILE_VALUE_REDUNDANT')
      .map(({ key, profiles }) => [key, profiles]),
    [['Orders/NewFormEnabled', ['test']]],
  );
  assert.deepEqual(report.findings.find(({ code }) => code === 'PROFILE_NAME_DIFFERS').profiles, ['test', 'restored']);
});

/** What the reader of corrections files says about a file with these entries: the refusal, or null when it reads. */
async function refusal(directory, write, corrections) {
  write('suggested.yml', YAML.stringify({ corrections }));
  const profileConfig = { profiles: { dev: {}, test: {}, staging: {} } };
  const files = [path.join(directory, 'suggested.yml')];
  return readCorrections({ files, root: directory }, { profileConfig }).then(
    () => null,
    (error) => error.message,
  );
}

test('--suggest prints one entry for each difference, which is refused until a person fills it in', async (t) => {
  const { command, directory, write } = drifting(t);
  const { status, stdout } = await command('--suggest', 'dev=test');
  assert.equal(status, 0);
  const { corrections } = YAML.parse(stdout);
  const set = { profile: 'test' };
  assert.deepEqual(
    corrections.map(({ target, expect, set: value, active }) => ({ target, expect, set: value, active })),
    [
      { target: { contentsnippet: 'Orders/NewFormEnabled' }, expect: 'false', set, active: undefined },
      { target: { contentsnippet: 'Site/SignIn/DialogEnabled' }, expect: 'false', set, active: undefined },
      { target: { environmentVariable: 'x_Pages' }, expect: '10', set, active: undefined },
      { target: { environmentVariable: 'x_ServiceUrl' }, expect: { sha256: sha256(DEV_URL) }, set, active: undefined },
      {
        target: { sitesetting: 'Webapi/x_order/fields' },
        expect: { sha256: sha256(EXPORTED_FIELDS) },
        set,
        active: undefined,
      },
      { target: { webfile: 'theme.css' }, expect: undefined, set: undefined, active: true },
    ],
  );
  assert.equal(new Set(corrections.map(({ id }) => id)).size, corrections.length);
  for (const entry of corrections) assert.deepEqual(entry.profiles, ['dev']);
  // The reader of corrections files refuses the draft until a person has filled in each purpose, reason, defect and, where the
  // entry changes who may read or write, changesAccess.
  const filled = (keys) => corrections.map((entry) => ({ ...entry, ...keys }));
  const access = ({ target }) => (target.sitesetting?.startsWith('Webapi/') ? { changesAccess: true } : {});
  assert.match(await refusal(directory, write, corrections), /purpose must be matches-live, fixes-defect, local-only/);
  const purpose = 'fixes-defect';
  assert.match(await refusal(directory, write, filled({ purpose })), /reason/);
  assert.match(await refusal(directory, write, filled({ purpose, reason: 'Invented.' })), /defect/);
  assert.match(
    await refusal(directory, write, filled({ purpose, reason: 'Invented.', defect: '101' })),
    /changesAccess/,
  );
  const complete = filled({ purpose, reason: 'Invented.', defect: '101' }).map((entry) => ({
    ...entry,
    ...access(entry),
  }));
  assert.equal(await refusal(directory, write, complete), null);
  assert.match(stdout, /# Changes who may read or write: add changesAccess: true/);
  assert.match(stdout, /# Left out, because deploymentProfiles\.differs lists them: 1\./);
  const json = await command('--suggest', 'dev=test', '--json');
  assert.equal(json.report.suggestion.trimEnd(), stdout.trimEnd());
});

test('--suggest marks a variable that an access setting reads', async (t) => {
  const { command, write } = drifting(t);
  write(
    'portal/sitesettings/bound.sitesetting.yml',
    YAML.stringify({
      adx_sitesettingid: '7a5e0000-0000-4000-8000-0000000000a1',
      adx_name: 'Webapi/x_order/enabled',
      adx_source: 1,
      adx_envvar_schema: 'X_PAGES',
    }),
  );
  const { stdout } = await command('--suggest', 'dev=test');
  assert.match(stdout, /# Changes who may read or write[^\n]*\n\s*- id: dev-[^\n]*x-pages/);
  assert.doesNotMatch(stdout, /# Changes who may read or write[^\n]*\n\s*- id: dev-[^\n]*x-serviceurl/);
});

test('--suggest expects null for a missing variable and leaves out what no entry can state', async (t) => {
  const { command, profile, write } = drifting(t, { differs: [] });
  profile('test', {
    adx_sitesetting: { telemetry: { adx_value: TEST_KEY } },
    adx_sitemarker: { marker: { adx_pageid: 'other' } },
  });
  write('portal/sitemarker.yml', '- adx_sitemarkerid: marker\n  adx_name: Orders\n  adx_pageid: page\n');
  write('settings/test.json', variables({ x_ServiceUrl: TEST_URL, x_Undefined: 'value' }));
  const { stdout } = await command('--suggest', 'staging=test');
  const { corrections } = YAML.parse(stdout);
  const url = corrections.find(({ target }) => target.environmentVariable === 'x_ServiceUrl');
  assert.equal(url.expect, null);
  assert.equal(corrections.find(({ target }) => target.sitemarker === 'Orders').field, 'pageid');
  assert.match(stdout, /# Left out: Site\/Telemetry\/Key \(the value looks like a secret\)\./);
  assert.match(stdout, /# Left out: x_Undefined \(no Solution defines the variable\)\./);
});

test('snippets with one name in two languages are separate rows and separate corrections', async (t) => {
  const { command, profile, write } = drifting(t);
  const language = (id, code, lcid) =>
    write(
      `portal/website-languages/${code}.websitelanguage.yml`,
      `adx_websitelanguageid: ${id}\nadx_name: ${code}\nadx_languagecode: ${code}\nadx_lcid: ${lcid}\n`,
    );
  language('english', 'en-US', 1033);
  language('german', 'de-DE', 1031);
  for (const [id, languageId] of [
    ['hello-en', 'english'],
    ['hello-de', 'german'],
  ])
    write(
      `portal/content-snippets/${id}.contentsnippet.yml`,
      `adx_contentsnippetid: ${id}\nadx_name: Orders/Hello\nadx_value: ${id}\nadx_contentsnippetlanguageid: ${languageId}\n`,
    );
  profile('test', { adx_contentsnippet: { 'hello-de': { adx_value: 'Neu' } } });
  const { report } = await command('--json');
  assert.deepEqual(
    report.rows
      .filter(({ key }) => key === 'Orders/Hello')
      .map(({ language: code, result }) => [code, result])
      .toSorted(),
    [
      ['de-DE', 'differs'],
      ['en-US', 'equal'],
    ],
  );
  const { stdout } = await command('--suggest', 'staging=test');
  assert.deepEqual(
    YAML.parse(stdout).corrections.find(({ target }) => target.contentsnippet === 'Orders/Hello').target,
    { contentsnippet: 'Orders/Hello', language: 'de-DE' },
  );
});

test('doctor --mirage prints the number of unexplained differences, and inspect reports the findings', async (t) => {
  const { hosted } = drifting(t);
  const { stdout } = await hosted('lense', 'doctor', '--mirage');
  assert.match(
    stdout,
    /profile comparison: 6 unexplained differences, 1 intended, 1 absent record \(paqvilo mirage compare-profiles\)/,
  );
  const inspected = JSON.parse((await hosted('mirage', 'inspect', '--site', 'contoso', '--json')).stdout);
  assert.equal(inspected.profileComparison.counts.unexplained, 6);
  assert.equal(inspected.profileComparison.rows, undefined);
  assert.ok(inspected.profileComparison.findings.some(({ code }) => code === 'PROFILE_RECORD_ABSENT'));
});

test('inspect and doctor say nothing about profiles that do not exist, and a pages module that fails is a finding of a gated run', async (t) => {
  const { hosted, write, file, command } = drifting(t);
  write('local/overlay.mjs', "export default () => { throw new Error('the module ran'); };");
  const catalogue = (deploymentProfiles) =>
    write('paqvilo.config.yml', contosoCatalogue({ port: 0, solutionRoots: ['solution'], deploymentProfiles }));
  catalogue({
    default: 'dev',
    profiles: { dev: { environmentVariables: 'settings/dev.json' }, staging: { pages: file('local/overlay.mjs') } },
  });
  const inspect = async () => JSON.parse((await hosted('mirage', 'inspect', '--site', 'contoso', '--json')).stdout);
  const { profileComparison, diagnostics } = await inspect();
  const [dev, staging] = profileComparison.profiles;
  assert.equal(dev.compared, true);
  assert.match(staging.error, /the module ran/);
  assert.deepEqual(
    diagnostics.filter(({ code }) => code === 'PROFILE_NOT_COMPARED').map(({ key, severity }) => [key, severity]),
    [['staging', 'warning']],
  );
  assert.equal((await hosted('mirage', 'inspect', '--site', 'contoso')).status, 0);
  const gated = JSON.parse(
    (await hosted('mirage', 'inspect', '--site', 'contoso', '--fail-on', 'warning', '--json')).stdout,
  );
  assert.equal(gated.ok, false);
  assert.match((await hosted('lense', 'doctor', '--mirage')).stdout, /not compared: staging/);
  const doctor = async (...args) =>
    JSON.parse((await hosted('lense', 'doctor', '--mirage', '--json', ...args)).stdout).reports[0];
  const isNotCompared = ({ code }) => code === 'PROFILE_NOT_COMPARED';
  const advisory = await doctor();
  assert.equal(advisory.findings.filter(isNotCompared).length, 1);
  assert.equal(advisory.errors.some(isNotCompared), false);
  for (const gate of [['--strict'], ['--fail-on', 'warning']]) {
    const report = await doctor(...gate);
    assert.equal(report.errors.filter(isNotCompared).length, 1, gate.join(' '));
    assert.equal(report.ready, false);
  }
  const { status, report } = await command('--json');
  assert.equal(status, 1);
  assert.match(report.profiles[1].error, /the module ran/);
  catalogue({});
  assert.equal((await inspect()).profileComparison, undefined);
  assert.doesNotMatch((await hosted('lense', 'doctor', '--mirage')).stdout, /profile comparison/);
});

// @test-kind security: the type of a Secret variable is certain, so not even a flag of it is printed
test('a flag, number or short text of a Secret variable is never printed', async (t) => {
  const { command, write, rowOf } = drifting(t);
  const secret = (name) =>
    write(
      `solution/environmentvariabledefinitions/${name}/environmentvariabledefinition.xml`,
      definition(name, 100000005),
    );
  for (const name of ['x_Vault', 'x_Number', 'x_Word']) secret(name);
  write('settings/dev.json', variables({ x_Vault: 'on', x_Number: '7', x_Word: 'blue' }));
  write('settings/test.json', variables({ x_Vault: 'yes', x_Number: '8', x_Word: 'green' }));
  const { report } = await command('--json');
  for (const name of ['x_Vault', 'x_Number', 'x_Word']) {
    const { dev, test: other } = rowOf(report, name).profiles;
    assert.deepEqual([dev.state, dev.value, other.state, other.value], ['hidden', 'A', 'hidden', 'B'], name);
  }
});

// @test-kind security: the hash of a value that can be found by trying, or of an address with a credential, does not enter a file that is meant to be committed
test('--suggest writes no hash of a short value and none of an address with a credential', async (t) => {
  const { command, profile, write } = drifting(t);
  const settings = {
    'Site/Contact': '+420123456789',
    'Site/Signed': 'https://files.example.invalid/a?sv=1&sig=AAA',
    'Site/Orders': 'https://api.example.invalid/orders?code=invented',
    'Site/User': 'https://someone:invented@api.example.invalid/orders',
    'Site/Plain': 'https://api.example.invalid/orders?api-version=1',
    'Site/Length19': 'nineteen characters',
    'Site/Length20': 'some twenty letters.',
  };
  const names = Object.keys(settings);
  write(
    'portal/sitesetting.yml',
    names
      .map((name, i) => `- adx_sitesettingid: s${i}\n  adx_name: ${name}\n  adx_value: "${settings[name]}"\n`)
      .join(''),
  );
  profile('dev', {});
  profile('test', {
    adx_sitesetting: Object.fromEntries(
      names.map((_, i) => [`s${i}`, { adx_value: 'https://other.example.invalid/' }]),
    ),
  });
  const { stdout } = await command('--suggest', 'dev=test');
  const { corrections } = YAML.parse(stdout);
  const kept = ['Site/Length20', 'Site/Plain'];
  assert.deepEqual(corrections.flatMap(({ target }) => target.sitesetting ?? []).toSorted(), kept);
  for (const name of names) assert.equal(stdout.includes(sha256(settings[name])), kept.includes(name), name);
  for (const name of ['Site/Signed', 'Site/Orders', 'Site/User'])
    assert.ok(stdout.includes(`# Left out: ${name} (an address in the value carries a credential).`), name);
  for (const name of ['Site/Contact', 'Site/Length19'])
    assert.ok(stdout.includes(`# Left out: ${name} (the value is too short for a safe hash).`), name);
  // The credential can also be in the value that the entry would take over.
  const reverse = (await command('--suggest', 'test=dev')).stdout;
  assert.ok(reverse.includes('# Left out: Site/Signed (an address in the value carries a credential).'));
});

test('an empty --profiles list is refused', async (t) => {
  const { command } = drifting(t);
  for (const list of [',', ' , ']) {
    const { status, report } = await command('--profiles', list, '--json');
    assert.equal(status, 1);
    assert.match(report.error.message, /--profiles names no profile/);
  }
  assert.equal((await command('--profiles', '')).status, 1);
});

test('fewer than two compared profiles are reported as nothing compared', async (t) => {
  const { command, hosted, write } = drifting(t);
  const { status, report } = await command('--profiles', 'staging', '--json');
  assert.equal(status, 0);
  assert.equal(report.nothingCompared, true);
  const { equal, intended, unexplained } = report.counts;
  assert.deepEqual([equal, intended, unexplained], [null, null, null]);
  const text = (await command('--profiles', 'staging')).stdout;
  assert.match(text, /^Nothing compared:/m);
  assert.doesNotMatch(text, /unexplained/);
  assert.equal((await command('--json')).report.nothingCompared, false);

  // Two profiles are configured, and the pages module of one fails: one is left.
  write('local/overlay.mjs', "export default () => { throw new Error('no data'); };");
  write(
    'paqvilo.config.yml',
    contosoCatalogue({
      port: 0,
      solutionRoots: ['solution'],
      deploymentProfiles: {
        default: 'dev',
        profiles: { dev: { environmentVariables: 'settings/dev.json' }, staging: { pages: 'local/overlay.mjs' } },
      },
    }),
  );
  const { stdout } = await hosted('lense', 'doctor', '--mirage');
  assert.match(stdout, /profile comparison: nothing compared; not compared: staging \(/);
  assert.doesNotMatch(stdout, /unexplained/);

  write('local/overlay.mjs', 'export default () => ({});');
  const compared = (await hosted('lense', 'doctor', '--mirage')).stdout;
  assert.match(compared, /profile comparison: 2 unexplained differences, 0 intended \(/);
});

test('a section that enabled switches off is named as not compared', async (t) => {
  const { command, hosted, write } = drifting(t);
  const catalogue = (enabled) =>
    write(
      'paqvilo.config.yml',
      contosoCatalogue({
        port: 0,
        solutionRoots: ['solution'],
        deploymentProfiles: {
          default: 'dev',
          enabled,
          profiles: Object.fromEntries(
            ['dev', 'test'].map((name) => [
              name,
              {
                pages: { source: `deployment-profiles/${name}.deployment.yml` },
                environmentVariables: `settings/${name}.json`,
              },
            ]),
          ),
        },
      }),
    );
  catalogue({ environmentVariables: false });
  const { report } = await command('--json');
  assert.deepEqual(report.disabledSections, ['environmentVariables']);
  assert.equal(report.nothingCompared, false);
  assert.equal(
    report.rows.some(({ kind }) => kind === 'environmentvariable'),
    false,
  );
  assert.match(
    (await command()).stdout,
    /environmentVariables: not compared: deploymentProfiles\.enabled switches it off/,
  );
  assert.match((await hosted('lense', 'doctor', '--mirage')).stdout, /; not compared: environmentVariables \(/);
  catalogue({ environmentVariables: false, pages: false });
  const none = (await command('--json')).report;
  assert.deepEqual([none.nothingCompared, none.counts.keys], [true, 0]);
});

test('each profile is read with the platform facts of the project portal before those of the catalogue', async (t) => {
  const { write, hosted } = smallPortal(t, {
    catalogue: contosoCatalogue({
      project: 'mirage.project.yml',
      // The catalogue alone states the data model; the portal of the project overrides the authorization model.
      dataModel: 'enhanced',
      authorizationModel: 'standard',
    }),
  });
  write('mirage.project.yml', {
    version: 2,
    solutions: ['solution'],
    portals: [
      {
        id: 'orders',
        path: 'portal',
        authorizationModel: 'enhanced',
        bootstrapVersion: 5,
        deploymentProfiles: {
          profiles: { stated: { pages: 'profiles/stated.yml' }, computed: { pages: 'profiles/computed.mjs' } },
        },
      },
    ],
  });
  write(
    'solution/Other/Solution.xml',
    '<ImportExportXml><SolutionManifest><UniqueName>Sample</UniqueName></SolutionManifest></ImportExportXml>',
  );
  write('portal/content-snippets/facts.contentsnippet.yml', 'adx_contentsnippetid: facts\nadx_name: Sample/Facts\n');
  const patch = (value) => ({ adx_contentsnippet: [{ adx_contentsnippetid: 'facts', adx_value: value }] });
  write('profiles/stated.yml', patch('enhanced enhanced 5'));
  // A pages module gets the portal as it was imported, so its value shows the facts of the import.
  write(
    'profiles/computed.mjs',
    `export default ({ portal: { platformFacts: f } }) => ({ adx_contentsnippet: [{ adx_contentsnippetid: 'facts',
      adx_value: [f.dataModel.value, f.authorizationModel.value, f.bootstrapVersion.value].join(' ') }] });`,
  );
  const { status, stdout } = await hosted('mirage', 'compare-profiles', '--site', 'contoso', '--json');
  assert.equal(status, 0, stdout);
  const row = JSON.parse(stdout).rows.find(({ key }) => key === 'Sample/Facts');
  assert.deepEqual([row.result, Object.keys(row.profiles)], ['equal', ['stated', 'computed']], stdout);
});

const correction = (id, target, change) => ({
  id,
  purpose: 'fixes-defect',
  reason: 'An invented reason.',
  defect: 'An invented defect.',
  target,
  ...change,
});
const LOCAL_COMPARISON = ['--profiles', 'dev,test', '--json'];

test('a difference that a correction closes names the entry and is no open one', async (t) => {
  const { command, write, rowOf, hosted } = drifting(t, { mirage: { corrections: 'corrections.json' } });
  const entries = [
    correction(
      'service-url',
      { environmentVariable: 'x_ServiceUrl' },
      {
        profiles: ['dev'],
        expect: { profile: 'dev' },
        set: { profile: 'test' },
      },
    ),
    correction(
      'dialog',
      { contentsnippet: 'Site/SignIn/DialogEnabled' },
      {
        profiles: ['dev'],
        expect: 'false',
        set: 'true',
      },
    ),
    // It changes one side, and the profiles still disagree.
    correction(
      'new-form',
      { contentsnippet: 'Orders/NewFormEnabled' },
      {
        profiles: ['dev'],
        expect: 'false',
        set: 'neither',
      },
    ),
    // The source no longer has what the entry expects, so it corrects nothing.
    correction(
      'pages',
      { environmentVariable: 'x_Pages' },
      {
        profiles: ['dev'],
        expect: '11',
        set: { profile: 'test' },
      },
    ),
  ];
  write('corrections.json', { corrections: entries });
  const { report } = await command(...LOCAL_COMPARISON);
  assert.deepEqual(rowOf(report, 'x_ServiceUrl').correctedBy, ['service-url']);
  assert.deepEqual(rowOf(report, 'Site/SignIn/DialogEnabled').correctedBy, ['dialog']);
  assert.deepEqual(rowOf(report, 'Orders/NewFormEnabled').unrepaired, [{ id: 'new-form', status: 'applied' }]);
  assert.equal(rowOf(report, 'Orders/NewFormEnabled').correctedBy, undefined);
  assert.equal(rowOf(report, 'x_Pages').correctedBy, undefined);
  assert.deepEqual(rowOf(report, 'x_Pages').unrepaired, [{ id: 'pages', status: 'source-changed' }]);
  assert.equal(rowOf(report, 'x_ServiceUrl').unrepaired, undefined);
  assert.equal(rowOf(report, 'x_ServiceUrl').result, 'differs');
  assert.equal(report.counts.corrected, 2);
  const finding = report.findings.find(({ key }) => key === 'x_ServiceUrl');
  assert.deepEqual([finding.severity, finding.correctedBy], ['info', ['service-url']]);
  assert.match(finding.message, /Corrected locally by service-url\.$/);
  const open = report.findings.find(({ key }) => key === 'x_Pages');
  assert.equal(open.severity, 'warning');
  assert.match(open.message, /still open: the correction pages is not applied: source-changed\.$/);

  const { stdout } = await command('--profiles', 'dev,test');
  assert.match(stdout, /^x_ServiceUrl .*\(corrected locally by service-url\)$/m);
  assert.match(stdout, /^Orders\/NewFormEnabled .*\(partly corrected by new-form\)$/m);
  assert.match(stdout, /, 2 corrected locally\.$/m);
  const suggested = (await command('--suggest', 'dev=test')).stdout;
  assert.match(suggested, /^# Left out: x_ServiceUrl \(corrected locally by service-url\)\.$/m);
  const targets = YAML.parse(suggested).corrections.map(({ target }) => Object.values(target)[0]);
  assert.equal(targets.includes('x_ServiceUrl'), false);
  assert.ok(targets.includes('Orders/NewFormEnabled'));

  // With three profiles the entry closes nothing for the one that still lacks the variable.
  const all = await command('--json');
  assert.deepEqual(rowOf(all.report, 'x_ServiceUrl').unrepaired, [{ id: 'service-url', status: 'applied' }]);
  assert.match((await hosted('lense', 'doctor', '--mirage')).stdout, /unexplained differences, 1 intended(?:,| \()/);
});

test('a variable that one profile lacks is handled once a correction gives it a value', async (t) => {
  const { command, write, rowOf } = drifting(t, { mirage: { corrections: 'corrections.json' } });
  write('settings/test.json', variables({ x_Pages: '20' }));
  const missing = correction(
    'missing-url',
    { environmentVariable: 'x_ServiceUrl' },
    {
      profiles: ['test'],
      expect: null,
      set: { profile: 'dev' },
    },
  );
  write('corrections.json', { corrections: [missing] });
  const { report } = await command(...LOCAL_COMPARISON);
  assert.deepEqual(rowOf(report, 'x_ServiceUrl').correctedBy, ['missing-url']);
  const { code, severity, correctedBy } = report.findings.find(({ key }) => key === 'x_ServiceUrl');
  assert.deepEqual([code, severity, correctedBy], ['PROFILE_VARIABLE_MISSING', 'info', ['missing-url']]);

  // An entry that no run with these profiles selects handles nothing.
  write('corrections.json', { corrections: [{ ...missing, profiles: ['staging'] }] });
  assert.equal(rowOf((await command(...LOCAL_COMPARISON)).report, 'x_ServiceUrl').correctedBy, undefined);

  // A file that cannot be used is said, and every difference stays open.
  write('corrections.json', { corrections: [{ ...missing, purpose: 'unknown' }] });
  const refused = (await command(...LOCAL_COMPARISON)).report;
  assert.equal(refused.counts.corrected, 0);
  assert.equal(refused.findings.filter(({ code: found }) => found === 'PROFILE_CORRECTIONS_NOT_READ').length, 2);
});

test('each variable of an entry with targets, and an optional file, counts by its own status', async (t) => {
  const { command, write, rowOf } = drifting(t, { mirage: { corrections: 'corrections.json' } });
  const local = (id, rest) => ({ id, purpose: 'local-only', reason: 'An invented reason.', ...rest });
  const entries = [
    local('own-urls', {
      targets: { environmentVariable: { x_ServiceUrl: null, x_Undefined: null } },
      expect: 'any',
      set: 'http://127.0.0.1:9/orders',
    }),
    local('own-form', {
      target: { contentsnippet: 'Orders/NewFormEnabled' },
      optional: true,
      expect: 'any',
      set: { file: 'own-form.txt' },
    }),
  ];
  write('corrections.json', { corrections: entries });
  const rowsOf = async () => (await command(...LOCAL_COMPARISON)).report;
  const report = await rowsOf();
  assert.deepEqual(rowOf(report, 'x_ServiceUrl').correctedBy, ['own-urls:x_ServiceUrl']);
  assert.equal(rowOf(report, 'Orders/NewFormEnabled').correctedBy, undefined);
  assert.deepEqual(rowOf(report, 'Orders/NewFormEnabled').unrepaired, [{ id: 'own-form', status: 'file-missing' }]);
  assert.equal(report.counts.corrected, 1, 'the variable that no Solution defines is not applied');
  write('own-form.txt', 'true');
  assert.deepEqual(rowOf(await rowsOf(), 'Orders/NewFormEnabled').correctedBy, ['own-form']);
});

test('--suggest starts with the schema of the installed toolkit', async (t) => {
  const { command, write } = drifting(t);
  assert.doesNotMatch((await command('--suggest', 'dev=test')).stdout, /yaml-language-server/);
  write('node_modules/paqvilo/schemas/corrections.schema.json', '{}');
  const { stdout } = await command('--suggest', 'dev=test');
  assert.match(
    stdout,
    /^# yaml-language-server: \$schema=\.\/node_modules\/paqvilo\/schemas\/corrections\.schema\.json\n# Differences/,
  );
  assert.ok(YAML.parse(stdout).corrections.length);
});

test('differs takes patterns, and the list of a site extends that of the defaults', async (t) => {
  const { command, write, rowOf, file } = withStagingVariables(t);
  const catalogue = JSON.parse(await fs.readFile(file('paqvilo.config.yml'), 'utf8'));
  const site = catalogue.sites.contoso.mirage.deploymentProfiles;
  const intended = async (defaults, own) => {
    site.differs = own;
    catalogue.defaults = { mirage: { deploymentProfiles: { differs: defaults } } };
    write('paqvilo.config.yml', catalogue);
    const { report } = await command('--json');
    return report.rows.filter((row) => row.intended).map(({ key }) => key);
  };
  assert.deepEqual(await intended([], ['x_*Url']), ['x_ServiceUrl']);
  assert.deepEqual(await intended([], ['X_*URL', 'environmentvariable:x_P*']), ['x_Pages', 'x_ServiceUrl']);
  assert.deepEqual(await intended([], ['contentsnippet:x_*', 'sitesetting:x_*']), []);
  // One star stays within a part between slashes, as in every other pattern of the configuration.
  assert.deepEqual(await intended([], ['Site/*']), []);
  assert.deepEqual(await intended([], ['Site/**']), ['Site/SignIn/DialogEnabled', 'Site/Telemetry/Key']);
  assert.deepEqual(await intended(['x_ServiceUrl'], ['x_Pages']), ['x_Pages', 'x_ServiceUrl']);
  assert.deepEqual(await intended(['x_ServiceUrl'], undefined), ['x_ServiceUrl']);
  assert.deepEqual(await intended(['x_ServiceUrl'], { replace: ['x_Pages'] }), ['x_Pages']);
  assert.deepEqual(await intended(['x_ServiceUrl'], { replace: [] }), []);
  assert.equal(rowOf((await command('--json')).report, 'x_ServiceUrl').intended, undefined);
  site.differs = { replaces: ['x_Pages'] };
  write('paqvilo.config.yml', catalogue);
  assert.match((await command()).stderr, /deploymentProfiles\.differs must be an object containing only replace/);
});

test('a page in one language is shown with the target that its correction takes', async (t) => {
  const { command, write, profile, rowOf, file } = drifting(t);
  const english = '55555555-5555-4555-8555-555555555555';
  const content = '66666666-6666-4666-8666-666666666666';
  write('portal/websitelanguage.yml', `- adx_websitelanguageid: ${english}\n  adx_name: English\n`);
  write(
    'portal/web-pages/home/content-pages/Home.en-US.webpage.yml',
    `adx_isroot: false\nadx_name: Home\nadx_partialurl: /\nadx_webpageid: ${content}\nadx_webpagelanguageid: ${english}\nadx_rootwebpageid: 44444444-4444-4444-8444-444444444444\nadx_copy: Exported text of the page\n`,
  );
  profile('dev', { adx_webpage: { [content]: { adx_copy: 'The text of the page on dev' } } });
  profile('test', { adx_webpage: { [content]: { adx_copy: 'The text of the page on test' } } });
  const { report } = await command(...LOCAL_COMPARISON);
  const row = report.rows.find(({ recordId, field }) => recordId === content && field === 'copy');
  const target = { webpage: 'Home', language: 'en-US' };
  assert.deepEqual(row.target, target);
  assert.deepEqual(rowOf(report, 'x_Pages').target, { environmentVariable: 'x_Pages' });
  assert.deepEqual(report.findings.find((finding) => finding.kind === 'webpage').target, target);
  const { stdout } = await command('--profiles', 'dev,test');
  assert.match(stdout, /^\{ webpage: Home, language: en-US \} copy {2}/m);
  assert.doesNotMatch(stdout, /\[en-US\]/);

  const suggested = YAML.parse((await command('--suggest', 'dev=test')).stdout).corrections;
  const entry = suggested.find((item) => item.target.webpage);
  assert.deepEqual(entry.target, target);
  // The target works: applied as suggested, it closes the difference.
  const decided = { ...entry, purpose: 'fixes-defect', reason: 'Invented.', defect: 'Invented.' };
  write('corrections.json', { corrections: [decided] });
  const catalogue = JSON.parse(await fs.readFile(file('paqvilo.config.yml'), 'utf8'));
  catalogue.sites.contoso.mirage.corrections = 'corrections.json';
  write('paqvilo.config.yml', catalogue);
  const corrected = (await command(...LOCAL_COMPARISON)).report;
  assert.deepEqual(corrected.rows.find(({ recordId, field }) => recordId === content && field === 'copy').correctedBy, [
    entry.id,
  ]);
});

test('differs silences other values, and a missing variable only where the entry says so', async (t) => {
  const { command, hosted, write, rowOf, file } = drifting(t);
  const catalogue = JSON.parse(await fs.readFile(file('paqvilo.config.yml'), 'utf8'));
  const compare = async (differs, defaults = []) => {
    catalogue.sites.contoso.mirage.deploymentProfiles.differs = differs;
    catalogue.defaults = { mirage: { deploymentProfiles: { differs: defaults } } };
    write('paqvilo.config.yml', catalogue);
    const { report } = await command('--json');
    const found = report.findings.filter(({ key }) => key === 'x_ServiceUrl').map(({ code }) => code);
    return { report, found, intended: rowOf(report, 'x_ServiceUrl').intended ?? false };
  };
  for (const entry of ['x_ServiceUrl', 'x_*Url', { key: 'x_*Url' }, { key: 'x_*Url', orMissing: false }]) {
    const { report, found, intended } = await compare([entry]);
    assert.deepEqual([found, intended], [['PROFILE_VARIABLE_MISSING'], false], JSON.stringify(entry));
    assert.equal(report.counts.intended, 0);
  }
  assert.match((await command()).stdout, /^x_ServiceUrl .*\(intended, but missing in staging\)$/m);
  const suggested = (await command('--suggest', 'staging=test')).stdout;
  assert.match(suggested, /Left out: x_ServiceUrl \(deploymentProfiles\.differs lists it, so staging needs a value/);

  const meant = { key: 'environmentvariable:x_*Url', orMissing: true };
  for (const [own, defaults] of [[[meant]], [{ replace: [meant] }], [['x_ServiceUrl'], [meant]]]) {
    const { found, intended } = await compare(own, defaults);
    assert.deepEqual([found, intended], [[], true]);
  }
  assert.match((await hosted('lense', 'doctor', '--mirage')).stdout, /unexplained differences, 1 intended/);

  for (const wrong of [{ orMissing: true }, { key: ' ' }, { key: 'x_ServiceUrl', orMissing: 'yes' }, { name: 'x' }]) {
    catalogue.sites.contoso.mirage.deploymentProfiles.differs = [wrong];
    write('paqvilo.config.yml', catalogue);
    assert.match((await command()).stderr, /deploymentProfiles\.differs must/, JSON.stringify(wrong));
  }
});

test('a standalone project compares the profiles that it inherits from its site', async (t) => {
  const { command, write } = drifting(t);
  const project = { version: 2, extends: './paqvilo.config.yml', site: 'contoso', runtime: { kind: 'dataverse-api' } };
  write('api.project.yml', project);
  const inherited = await command('--project', 'api.project.yml', '--json');
  assert.deepEqual(
    inherited.report?.profiles?.map(({ id }) => id),
    ['dev', 'test', 'staging'],
    inherited.stderr,
  );
  write('api.project.yml', { ...project, deploymentProfiles: {} });
  assert.match((await command('--project', 'api.project.yml')).stderr, /configures no deployment profiles/);
});
