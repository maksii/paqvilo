// @test-kind contract: Doctor, Setup, inspect and preflight judge the settings that a start of a linked site uses (docs/configuration.md, docs/project-scaffold.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { configuredRuntimeOptions, resolveRuntimeSelection } from '../mirage/lib/configured-runtime.mjs';
import { observedForProfile } from '../mirage/lib/project-config.mjs';
import { SetupStore } from '../lense/setup/store.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';

const SITE = ['--config', 'paqvilo.config.yml', '--site', 'contoso'];
const output = ({ stdout, stderr }) => stdout + stderr;
const WEB_FILE_SETTINGS = ['webFileMimeCharset', 'webFileLastModified'];

/** The site contoso, whose source is the second portal of its project; `mirage` are settings of the site. */
function linkedSite(t, { project = {}, main = {}, other = {}, mirage = {} } = {}) {
  const site = smallPortal(t, { catalogue: contosoCatalogue({ port: 0, project: 'mirage.project.yml', ...mirage }) });
  fs.cpSync(site.file('portal'), site.file('second'), { recursive: true });
  site.write('mirage.project.yml', {
    version: 2,
    defaultPortal: 'other',
    portals: [
      { id: 'other', source: 'second', ...other },
      { id: 'main', source: 'portal', ...main },
    ],
    solutions: [],
    ...project,
  });
  return site;
}

/** The facts and the web file settings of a report: the observed value, else what the data model selects. */
const fromFacts = ({ dataModel, bootstrapVersion }) => ({
  dataModel: [dataModel.value, dataModel.source],
  bootstrapVersion: [bootstrapVersion.value, bootstrapVersion.source],
  webFiles: Object.fromEntries(
    WEB_FILE_SETTINGS.map((name) => [name, dataModel.selects[name]?.observed ?? dataModel.selects[name]?.value]),
  ),
});

async function runtimeOf(site) {
  const selection = await resolveRuntimeSelection({ config: site.file('paqvilo.config.yml'), site: 'contoso' });
  const options = configuredRuntimeOptions(selection);
  const profile = options.deploymentProfiles?.default ?? null;
  return { ...options, profile, inForce: observedForProfile(options.observed, options.deploymentProfiles, profile) };
}
const json = async (site, product, ...args) => {
  const result = await site.hosted(product, args[0], ...SITE, ...args.slice(1), '--json');
  assert.ok(result.stdout.startsWith('{'), output(result));
  return JSON.parse(result.stdout);
};
const doctorOf = async (site) => (await json(site, 'lense', 'doctor', '--mirage')).reports[0].mirage;
const setupOf = async (site) => {
  const snapshot = await new SetupStore({ directory: site.directory, processEnv: {} }).snapshot();
  return { ...snapshot.sites.find(({ id }) => id === 'contoso'), findings: snapshot.findings };
};

test('the same linked site has the same settings in the runtime, Doctor, Setup, inspect and preflight', async (t) => {
  const site = linkedSite(t, {
    main: { dataModel: 'standard', bootstrapVersion: 5 },
    other: { dataModel: 'enhanced', bootstrapVersion: 3, observed: { loginPath: '/other' } },
    mirage: {
      deploymentProfiles: { default: 'dev', profiles: { dev: {}, test: {} } },
      observed: {
        webFileMimeCharset: 'source',
        profiles: { dev: { loginPath: '/dev' }, test: { loginPath: '/test' } },
      },
    },
  });
  const runtime = await runtimeOf(site);
  assert.equal(runtime.sourceDir, site.file('portal'));
  assert.deepEqual(
    [runtime.dataModel, runtime.bootstrapVersion, runtime.profile, runtime.inForce.loginPath],
    ['standard', 5, 'dev', '/dev'],
  );
  const expected = {
    dataModel: ['standard', 'configured'],
    bootstrapVersion: [5, 'configured'],
    webFiles: { webFileMimeCharset: 'source', webFileLastModified: 'content' },
  };
  assert.equal(runtime.inForce.webFileMimeCharset, expected.webFiles.webFileMimeCharset);

  const doctor = await doctorOf(site);
  const inspected = (await json(site, 'mirage', 'inspect')).portals.find(({ id }) => id === 'main');
  const { sources } = await json(site, 'mirage', 'preflight');
  for (const [name, facts] of Object.entries({
    doctor: doctor.platformFacts,
    inspect: inspected.platformFacts,
    preflight: sources.portal.platformFacts,
  }))
    assert.deepEqual(fromFacts(facts), expected, name);
  assert.deepEqual([doctor.observed.loginPath, doctor.observedSource], ['/dev', 'catalogue']);
  assert.deepEqual(
    doctor.warnings.filter((text) => /observed|dataModel|bootstrapVersion/.test(text)),
    [],
  );
  for (const report of [doctor, inspected, sources]) assert.equal(report.observedProfiles.profile, 'dev');

  const setup = await setupOf(site);
  const { value, source, selects } = setup.dataModel;
  assert.deepEqual(fromFacts({ ...doctor.platformFacts, dataModel: { value, source, selects } }), expected, 'setup');
  assert.deepEqual(setup.observedProfiles.profile, 'dev');
});

test('Doctor finds a missing corrections file of the linked portal that is not the default one', async (t) => {
  const site = linkedSite(t, { main: { corrections: 'missing.yml' } });
  await assert.rejects(
    async () => (await import('../mirage/lib/deployment-profiles.mjs')).loadPortalProfile(await runtimeOf(site)),
    /missing\.yml/,
  );
  const preflight = await site.hosted('mirage', 'preflight', ...SITE, '--json');
  assert.equal(preflight.status, 2, output(preflight));
  const doctor = await doctorOf(site);
  assert.equal(doctor.ready, false);
  assert.match(doctor.errors.map((error) => error.message ?? error).join('\n'), /missing\.yml/);
});

test('inspect keeps a linked standalone project and uses the deployment profile that it configures', async (t) => {
  const deploymentProfiles = { default: 'dev', profiles: { dev: {}, test: {} } };
  const site = linkedSite(t, {
    project: { runtime: { kind: 'dataverse-api' }, portals: [], defaultPortal: undefined, deploymentProfiles },
  });
  const report = await json(site, 'mirage', 'inspect', '--deployment-profile', 'test');
  assert.equal(report.configFile ?? report.projectFile ?? report.project, site.file('mirage.project.yml'));
  assert.equal(report.runtime.kind, 'dataverse-api');
});

test('inspect keeps a linked project whose deployment profiles the catalogue site has', async (t) => {
  const site = linkedSite(t, {
    main: { dataModel: 'standard' },
    mirage: { deploymentProfiles: { default: 'dev', profiles: { dev: {}, test: {} } } },
  });
  const report = await json(site, 'mirage', 'inspect', '--deployment-profile', 'test');
  const main = report.portals?.find(({ id }) => id === 'main');
  assert.deepEqual([main?.dataModel, main?.dataModelSource], ['standard', 'configured']);
  assert.equal(main.profileSelection.profile ?? main.profileSelection.active, 'test');
});

test('doctor --settings names the source of each setting and what applies without the declaration', async (t) => {
  const site = linkedSite(t, {
    main: { dataModel: 'standard' },
    project: { platform: { QueryLinkEntityLimit: 75 } },
    mirage: {
      dataModel: 'enhanced',
      bootstrapVersion: 5,
      deploymentProfiles: { default: 'dev', profiles: { dev: {}, test: { extends: 'dev' } } },
      observed: { loginPath: '/site', profiles: { dev: { loginPath: '/dev' }, test: { customErrors: 'disabled' } } },
    },
  });
  const catalogue = JSON.parse(fs.readFileSync(site.file('paqvilo.config.yml'), 'utf8'));
  catalogue.defaults = { mirage: { bootstrapVersion: 3, observed: { loginPath: '/all' } } };
  site.write('paqvilo.config.yml', catalogue);
  const settingsOf = async (...args) => {
    const { profile, settings } = (await json(site, 'lense', 'doctor', '--settings', ...args)).reports[0].mirage
      .settings;
    return { profile, row: (name) => settings.find(({ setting }) => setting === name) };
  };
  const { profile, row } = await settingsOf();
  assert.equal(profile, 'dev');
  assert.deepEqual(row('dataModel'), {
    setting: 'dataModel',
    value: 'standard',
    source: 'declared',
    place: 'portals.main.dataModel',
    without: {
      value: 'enhanced',
      source: 'declared',
      place: 'sites.contoso.mirage.dataModel',
      changes: [
        { setting: 'observed.searchPage', from: 'keyword', to: 'summary', inferred: true },
        { setting: 'observed.webFileLastModified', from: 'content', to: 'none' },
        { setting: 'observed.webFileMimeCharset', from: 'utf8', to: 'source' },
      ],
    },
  });
  assert.deepEqual(row('bootstrapVersion').without, {
    value: 3,
    source: 'declared',
    place: 'defaults.mirage.bootstrapVersion',
    changes: [],
  });
  assert.deepEqual(row('authorizationModel'), { setting: 'authorizationModel', value: 'standard', source: 'default' });
  assert.deepEqual(row('observed.loginPath'), {
    setting: 'observed.loginPath',
    value: '/dev',
    source: 'observed',
    place: 'sites.contoso.mirage.observed.profiles.dev.loginPath',
    profile: 'dev',
    without: { value: '/site', source: 'observed', place: 'sites.contoso.mirage.observed.loginPath' },
  });
  assert.equal(row('observed.webFileLastModified').source, 'dataModel');
  assert.equal(row('observed.customErrors').source, 'default');
  assert.equal(row('platform').place, 'platform');

  const other = await settingsOf('--deployment-profile', 'test');
  assert.equal(other.row('observed.loginPath').profile, 'dev', 'the profile that test extends');
  assert.equal(other.row('observed.customErrors').profile, 'test');

  const text = output(await site.hosted('lense', 'doctor', ...SITE, '--settings')).replaceAll(/\s+/g, ' ');
  assert.match(
    text,
    /dataModel standard \(portals\.main\.dataModel\); without it: enhanced \(sites\.contoso\.mirage\.dataModel\)/,
  );
  const refused = await site.hosted('lense', 'doctor', ...SITE, '--deployment-profile', 'test');
  assert.match(output(refused), /Add --settings/);
});

test('doctor --settings tells the export and the files of a deployment profile from a declaration', async (t) => {
  const site = linkedSite(t, {
    mirage: {
      project: undefined,
      bootstrapVersion: 5,
      deploymentProfiles: { default: 'dev', profiles: { dev: { pages: 'dev.yml' }, plain: {} } },
    },
  });
  const setting = (value) => [
    {
      adx_sitesettingid: '55555555-5555-4555-8555-555555555555',
      adx_name: 'Site/BootstrapV5Enabled',
      adx_value: value,
    },
  ];
  site.write('portal/sitesetting.yml', setting('false'));
  site.write('dev.yml', { adx_sitesetting: setting('true') });
  const row = async (profile) =>
    (
      await json(site, 'lense', 'doctor', '--settings', '--deployment-profile', profile)
    ).reports[0].mirage.settings.settings.find((entry) => entry.setting === 'bootstrapVersion');
  const ignored = ['sites.contoso.mirage.bootstrapVersion'];
  assert.deepEqual(await row('dev'), {
    setting: 'bootstrapVersion',
    value: 5,
    source: 'profile',
    profile: 'dev',
    ignored,
  });
  assert.deepEqual(await row('plain'), { setting: 'bootstrapVersion', value: 3, source: 'export', ignored });
});
