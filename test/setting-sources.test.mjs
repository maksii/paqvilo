// @test-kind contract: what `lense doctor --settings` says about a removal is what the configuration resolves to without the declaration (docs/configuration.md "Which settings does your project need?")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../lense/config.mjs';
import { mirageReadiness } from '../lense/mirage-readiness.mjs';
import { configuredRuntimeOptions, resolveRuntimeSelection } from '../mirage/lib/configured-runtime.mjs';
import { searchPageContent } from '../mirage/lib/platform-manifest.mjs';
import { createSimulator } from '../mirage/server.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';
import { sourceWorktreeFixture } from './helpers/source-worktree.mjs';

const SITE = ['--config', 'paqvilo.config.yml', '--site', 'contoso'];
const PLACE = 'sites.contoso.mirage';
const output = ({ stdout, stderr }) => stdout + stderr;

/** The site contoso with these `mirage` settings over those of `defaults`. */
const siteWith = (t, mirage, defaults) =>
  smallPortal(t, {
    catalogue: {
      ...contosoCatalogue({ port: 0, ...mirage }),
      ...(defaults ? { defaults: { mirage: defaults } } : {}),
    },
  });

async function json(site, product, ...args) {
  const result = await site.hosted(product, args[0], ...SITE, ...args.slice(1), '--json');
  assert.ok(result.stdout.startsWith('{'), output(result));
  return JSON.parse(result.stdout);
}

/** The Mirage report of Doctor, and a reader of its settings by name. */
async function doctorOf(site) {
  const { mirage } = (await json(site, 'lense', 'doctor', '--settings')).reports[0];
  return { mirage, row: (name) => mirage.settings.settings.find(({ setting }) => setting === name) };
}
const textOf = async (site) => output(await site.hosted('lense', 'doctor', ...SITE, '--settings'));

test('a null that hides an inherited fact is the declaration, and removing it changes what it held back', async (t) => {
  const inherited = { dataModel: 'standard', authorizationModel: 'enhanced' };
  const observed = { recordFilterDelaySeconds: 300 };
  const masked = siteWith(t, { dataModel: null, authorizationModel: null, observed }, inherited);
  const { row } = await doctorOf(masked);
  assert.deepEqual(row('dataModel'), {
    setting: 'dataModel',
    value: 'standard',
    source: 'default',
    place: `${PLACE}.dataModel`,
    masks: ['defaults.mirage.dataModel'],
    without: {
      value: 'standard',
      source: 'declared',
      place: 'defaults.mirage.dataModel',
      changes: [
        { setting: 'observed.webFileLastModified', from: 'none', to: 'content' },
        { setting: 'observed.webFileMimeCharset', from: 'source', to: 'utf8' },
      ],
    },
  });
  assert.deepEqual(row('authorizationModel').without, {
    value: 'enhanced',
    source: 'declared',
    place: 'defaults.mirage.authorizationModel',
    changes: [{ setting: 'observed.recordFilterDelaySeconds', from: 0, to: 300 }],
  });
  assert.match(
    (await textOf(masked)).replaceAll(/\s+/g, ' '),
    /authorizationModel standard \(default, because null at sites\.contoso\.mirage\.authorizationModel hides defaults\.mirage\.authorizationModel\); without it: enhanced/,
  );

  // The prediction is what the site resolves to without the null.
  const { row: removed } = await doctorOf(siteWith(t, { dataModel: null, observed }, inherited));
  assert.deepEqual(
    [removed('authorizationModel').value, removed('observed.recordFilterDelaySeconds').effect],
    ['enhanced', undefined],
  );
});

test('a null that hides observed settings has the same answer', async (t) => {
  const inherited = { observed: { loginPath: '/all' } };
  const block = (await doctorOf(siteWith(t, { observed: null }, inherited))).row('observed');
  assert.deepEqual(block, {
    setting: 'observed',
    source: 'default',
    place: `${PLACE}.observed`,
    masks: ['defaults.mirage.observed'],
    without: {
      source: 'declared',
      place: 'defaults.mirage.observed',
      changes: [{ setting: 'observed.loginPath', from: '/SignIn', to: '/all' }],
    },
  });
  const { row } = await doctorOf(siteWith(t, { observed: { loginPath: null } }, inherited));
  assert.deepEqual(row('observed.loginPath').masks, ['defaults.mirage.observed.loginPath']);
  assert.deepEqual(row('observed.loginPath').without, {
    value: '/all',
    source: 'observed',
    place: 'defaults.mirage.observed.loginPath',
  });
});

test('a null that hides the observed settings of the deployment profiles has the same answer', async (t) => {
  const deploymentProfiles = { default: 'dev', profiles: { dev: {} } };
  const inherited = { observed: { loginPath: '/all', profiles: { dev: { loginPath: '/dev' } } } };
  const { row } = await doctorOf(siteWith(t, { deploymentProfiles, observed: { profiles: null } }, inherited));
  assert.deepEqual([row('observed.loginPath').value, row('observed.loginPath').without.value], ['/all', '/SignIn']);
  assert.deepEqual(row('observed.profiles'), {
    setting: 'observed.profiles',
    source: 'default',
    place: `${PLACE}.observed.profiles`,
    masks: ['defaults.mirage.observed.profiles'],
    without: {
      source: 'declared',
      place: 'defaults.mirage.observed.profiles',
      changes: [{ setting: 'observed.loginPath', from: '/all', to: '/dev' }],
    },
  });
  const { row: removed } = await doctorOf(siteWith(t, { deploymentProfiles }, inherited));
  assert.equal(removed('observed.loginPath').value, '/dev');
});

test('a removal is judged with the source profile that is selected', async (t) => {
  const { configDir, repo, dev } = sourceWorktreeFixture(t);
  const config = path.join(configDir, 'paqvilo.config.yml');
  const page = 'adx_name: Home\nadx_partialurl: /\nadx_webpageid: 44444444-4444-4444-8444-444444444444\n';
  for (const [folder, settings] of [
    [repo, '[]'],
    [dev, JSON.stringify([{ adx_sitesettingid: 's', adx_name: 'Site/BootstrapV5Enabled', adx_value: 'true' }])],
  ]) {
    fs.mkdirSync(path.join(folder, 'base'));
    fs.mkdirSync(path.join(folder, 'bin'));
    fs.mkdirSync(path.join(folder, 'site/web-pages/home'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'site/website.yml'), 'adx_name: Contoso\nadx_websiteid: w\n');
    fs.writeFileSync(path.join(folder, 'site/web-pages/home/Home.webpage.yml'), page);
    fs.writeFileSync(path.join(folder, 'site/sitesetting.yml'), settings);
  }
  const branch = 'feature/dev';
  const contoso = {
    source: 'site',
    environments: { local: 'https://local.example.test' },
    sourceProfiles: { development: { portal: { branch }, solutions: { branch }, plugins: { branch } } },
    mirage: {
      port: 0,
      dataModel: 'standard',
      solutionRoots: ['base'],
      pluginAssemblyBuilds: 'main/bin',
      observed: { loginPath: '/login' },
    },
  };
  fs.writeFileSync(config, JSON.stringify({ sourceRoot: 'main', sites: { contoso } }));
  const rowsWith = async (profile) => {
    const cfg = await loadConfig({ config, site: 'contoso', 'source-profile': profile }, {});
    const { settings } = (await mirageReadiness(cfg, { settingsProfile: null })).settings;
    return (name) => settings.find(({ setting }) => setting === name);
  };
  const selected = await rowsWith('development');
  assert.deepEqual([selected('bootstrapVersion').value, selected('bootstrapVersion').source], [5, 'export']);
  assert.match(selected('solutionRoots').without.invalid, /sourceProfiles\.development\.solutions requires/);
  assert.match(selected('pluginAssemblyBuilds').without.invalid, /sourceProfiles\.development\.plugins requires/);
  assert.deepEqual(selected('observed.loginPath').without, { value: '/SignIn', source: 'default' });
  assert.deepEqual(
    selected('dataModel').without.changes.map(({ setting }) => setting),
    ['observed.webFileLastModified', 'observed.webFileMimeCharset'],
  );
  const plain = await rowsWith('default');
  assert.equal(plain('bootstrapVersion').value, 3);
  assert.deepEqual(plain('solutionRoots').without, { source: 'default' });
  assert.deepEqual(plain('pluginAssemblyBuilds').without, { source: 'default' });
});

test('a removal that a start refuses is reported with the refusal and not as a default', async (t) => {
  const deploymentProfiles = { default: 'dev', profiles: { dev: {} } };
  const observed = { siteVisibility: 'public', corsPages: ['/about/'], profiles: { dev: { loginPath: '/dev' } } };
  const site = siteWith(t, { deploymentProfiles, observed });
  const { row } = await doctorOf(site);
  assert.deepEqual(Object.keys(row('observed.siteVisibility').without), ['invalid']);
  assert.match(row('observed.siteVisibility').without.invalid, /corsPages requires siteVisibility public/);
  assert.match(row('deploymentProfiles').without.invalid, /unknown deployment profile 'dev'/);
  assert.deepEqual(row('observed.corsPages').without, { value: null, source: 'default' });
  assert.match(
    (await textOf(site)).replaceAll(/\s+/g, ' '),
    /observed\.siteVisibility public \([^)]*\); keep it, without it a start refuses the configuration: /,
  );
});

test('a standalone project reports what the site it extends gives when a declaration is removed', async (t) => {
  const site = siteWith(t, {
    project: 'api.project.yml',
    runtime: { kind: 'dataverse-api' },
    observed: { dataverseBulkTargetType: 'required', loginPath: '/site' },
  });
  site.write('api.project.yml', {
    version: 2,
    extends: 'paqvilo.config.yml',
    site: 'contoso',
    runtime: { kind: 'dataverse-api' },
    observed: { loginPath: '/project' },
  });
  const { row } = await doctorOf(site);
  assert.equal(row('observed.loginPath').place, 'observed.loginPath');
  assert.deepEqual(row('observed.loginPath').without, {
    value: '/site',
    source: 'observed',
    place: 'extends contoso.observed.loginPath',
  });
  assert.deepEqual(row('observed.dataverseBulkTargetType').ignored, [
    'extends contoso.observed.dataverseBulkTargetType',
    `${PLACE}.observed.dataverseBulkTargetType`,
  ]);
  site.write('api.project.yml', { version: 2, extends: 'paqvilo.config.yml', site: 'contoso' });
  const { row: inherited } = await doctorOf(site);
  assert.equal(inherited('observed.loginPath').place, 'extends contoso.observed.loginPath');
  assert.deepEqual(inherited('observed.loginPath').without, { value: '/SignIn', source: 'default' });
});

test('Doctor, preflight, inspect and the running portal report the same observed values that change nothing', async (t) => {
  const observed = {
    recordFilterDelaySeconds: 300,
    webFileMimeCharset: 'utf8',
    headers: { page: { 'x-frame-options': 'SAMEORIGIN' } },
    profiles: { dev: { loginPath: '/SignIn' } },
  };
  const deploymentProfiles = { default: 'dev', profiles: { dev: {} } };
  const facts = { dataModel: 'standard', authorizationModel: 'standard' };
  const site = siteWith(t, { ...facts, deploymentProfiles, observed });
  const { mirage, row } = await doctorOf(site);
  const observedOnly = (findings) =>
    findings
      .filter(({ code }) => code.startsWith('OBSERVED_'))
      .map(({ code, severity, setting, profile, message }) => ({ code, severity, setting, profile, message }));
  const found = observedOnly(mirage.findings);
  assert.deepEqual(Object.fromEntries(found.map(({ setting, code }) => [setting, code])), {
    loginPath: 'OBSERVED_VALUE_REDUNDANT',
    webFileMimeCharset: 'OBSERVED_VALUE_REDUNDANT',
    'headers.page.x-frame-options': 'OBSERVED_VALUE_REDUNDANT',
    recordFilterDelaySeconds: 'OBSERVED_VALUE_NOT_USED',
  });
  assert.deepEqual(observedOnly((await json(site, 'mirage', 'preflight')).diagnostics), found, 'preflight');
  assert.deepEqual(observedOnly((await json(site, 'mirage', 'inspect')).diagnostics), found, 'inspect');
  const selection = await resolveRuntimeSelection({ config: site.file('paqvilo.config.yml'), site: 'contoso' });
  const app = await createSimulator({ ...configuredRuntimeOptions(selection), watch: false, port: 0 });
  ownedFixture(t).add(() => app.close());
  for (const view of ['diagnostics', 'state'])
    assert.deepEqual(
      observedOnly((await (await fetch(`${app.url}/_sim/api/${view}`)).json()).diagnostics),
      found,
      `the running portal: ${view}`,
    );
  const declaredAndEffective = (name) => {
    const { value, effective, effect } = row(name);
    return [value, effective, effect];
  };
  assert.deepEqual(declaredAndEffective('observed.recordFilterDelaySeconds'), [300, 0, 'not used']);
  assert.deepEqual(declaredAndEffective('observed.webFileMimeCharset'), ['utf8', undefined, undefined]);
});

const observedFindings = ({ findings = [], diagnostics = findings }) =>
  diagnostics.filter(({ code }) => code.startsWith('OBSERVED_'));

test('public visibility that only another profile needs is not called redundant, and a start needs it', async (t) => {
  const settings = (site) => ({
    dataModel: 'standard',
    deploymentProfiles: { default: 'dev', profiles: { dev: {}, qa: {} } },
    observed: { ...site, profiles: { qa: { corsPages: ['/about/'] } } },
  });
  const site = siteWith(t, settings({ siteVisibility: 'public' }));
  const { mirage, row } = await doctorOf(site);
  assert.deepEqual(observedFindings(mirage), []);
  assert.match(
    row('observed.siteVisibility').without.invalid,
    /profiles\.qa\.corsPages requires siteVisibility public/,
  );
  for (const command of ['preflight', 'inspect'])
    assert.deepEqual(observedFindings(await json(site, 'mirage', command)), [], command);
  assert.equal((await site.hosted('mirage', 'preflight', ...SITE)).status, 0);
  assert.equal((await siteWith(t, settings({})).hosted('mirage', 'preflight', ...SITE)).status, 2);
});

test('a header that the export decides is deleted only after the other profiles were checked', async (t) => {
  const messageOf = async (deploymentProfiles) => {
    const observed = { headers: { page: { 'x-frame-options': 'SAMEORIGIN' } } };
    const [finding] = observedFindings((await doctorOf(siteWith(t, { deploymentProfiles, observed }))).mirage);
    return finding.message;
  };
  assert.match(await messageOf({ default: 'dev', profiles: { dev: {} } }), /Delete this setting\.$/);
  const several = await messageOf({ default: 'dev', profiles: { dev: {}, qa: {}, uat: {} } });
  assert.match(several, /check that the same is true with deployment profile qa and with deployment profile uat\.$/);
  assert.doesNotMatch(several, /Delete this setting\./);
});

test('Doctor resolves the values, the facts and the findings for the profile that is asked for', async (t) => {
  const site = siteWith(t, {
    dataModel: 'standard',
    authorizationModel: 'standard',
    deploymentProfiles: { default: 'dev', profiles: { dev: {}, qa: {} } },
    observed: { profiles: { dev: { loginPath: '/SignIn' }, qa: { recordFilterDelaySeconds: 300 } } },
  });
  const named = ({ code, setting, profile }) => [code, setting, profile];
  const inactive = [['OBSERVED_VALUE_NOT_USED', 'recordFilterDelaySeconds', 'qa']];
  const selected = ['--deployment-profile', 'qa'];
  const { mirage } = (await json(site, 'lense', 'doctor', '--settings', ...selected)).reports[0];
  assert.equal(mirage.settings.profile, 'qa');
  assert.deepEqual(mirage.observed, { recordFilterDelaySeconds: 300 });
  assert.equal(mirage.observedProfiles.profile, 'qa');
  assert.deepEqual(observedFindings(mirage).map(named), inactive);
  assert.equal(mirage.deploymentProfiles.default, 'dev', 'the profile of a start stays named');
  for (const command of ['preflight', 'inspect'])
    assert.deepEqual(observedFindings(await json(site, 'mirage', command, ...selected)).map(named), inactive, command);
  const text = output(await site.hosted('lense', 'doctor', ...SITE, '--settings', ...selected)).replaceAll(/\s+/g, ' ');
  assert.match(text, /mirage platform facts with deployment profile qa: dataModel standard/);
  assert.match(text, /mirage observed \(catalogue\) with deployment profile qa: recordFilterDelaySeconds 300/);

  const start = (await doctorOf(site)).mirage;
  assert.deepEqual(observedFindings(start).map(named), [['OBSERVED_VALUE_REDUNDANT', 'loginPath', 'dev']]);
  assert.doesNotMatch(await textOf(site), /(?:facts|\(catalogue\)) with deployment profile/);
  const unknown = await site.hosted('lense', 'doctor', ...SITE, '--settings', '--deployment-profile', 'prod');
  assert.match(output(unknown), /Unknown deployment profile 'prod'/);
});

test('the text lists the values that change nothing at run time apart from the controls', async (t) => {
  const platform = { QueryLinkEntityLimit: 20, IsUserAccessAuditEnabled: true };
  const site = siteWith(t, { platform, observed: { loginPath: '/login' } });
  assert.deepEqual((await doctorOf(site)).row('platform').catalogueOnly, ['IsUserAccessAuditEnabled']);
  const [controls, inert] = (await textOf(site)).split('declared, but they change nothing at run time:');
  assert.match(controls, /observed\.loginPath \/login/);
  assert.match(inert, /platform\.IsUserAccessAuditEnabled/);
  assert.doesNotMatch(inert, /QueryLinkEntityLimit/);
});

test('the search page has one default, and the reports name it as inferred', async (t) => {
  for (const [dataModel, page] of [
    [undefined, 'keyword'],
    ['standard', 'keyword'],
    ['enhanced', 'summary'],
  ]) {
    const site = siteWith(t, { dataModel });
    const { mirage, row } = await doctorOf(site);
    const { selects, infers } = mirage.platformFacts.dataModel;
    assert.equal(Object.hasOwn(selects, 'searchPage'), false, 'not a default that the fact selects');
    assert.equal(infers.searchPage.value, page);
    assert.match(infers.searchPage.evidence, /1 of 2 sites has keyword search/);
    const { value, source, inferred, evidence } = row('observed.searchPage');
    assert.deepEqual([value, source, inferred, evidence], [page, 'dataModel', true, infers.searchPage.evidence]);
    assert.equal(searchPageContent({ format: dataModel ?? 'standard' }) === null, page === 'keyword');
    assert.match(
      (await textOf(site)).replaceAll(/\s+/g, ' '),
      new RegExp(`observed\\.searchPage ${page} \\(inferred from dataModel\\)`),
    );
  }
  const { mirage, row } = await doctorOf(siteWith(t, { dataModel: 'standard', observed: { searchPage: 'summary' } }));
  assert.equal(mirage.platformFacts.dataModel.infers.searchPage.observed, 'summary');
  assert.deepEqual(row('observed.searchPage').without, { value: 'keyword', source: 'dataModel', inferred: true });
});
