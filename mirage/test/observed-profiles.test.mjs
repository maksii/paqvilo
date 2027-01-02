// @test-kind contract: observed settings of the active deployment profile lie over those of the site, and a switch to other values asks for a restart (docs/configuration.md, mirage/docs/deployment-profiles.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { createSimulator } from '../server.mjs';
import { preflight } from '../lib/preflight.mjs';
import {
  observedConfig,
  observedForProfile,
  observedWithoutProfiles,
  loadProjectConfig,
} from '../lib/project-config.mjs';
import { observedPlace } from '../lib/observed-profiles.mjs';
import { resolveDeploymentProfiles } from '../lib/deployment-profiles.mjs';
import { observedChanges } from '../lib/observed-export-findings.mjs';
import { observedRedundancies } from '../lib/observed-settings.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { profileFixture } from './fixtures/deployment-profiles.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';

const profiles = { profiles: { dev: {}, test: {} } };
const settled = (observed, id) => observedForProfile(observedConfig(observed), profiles, id);
const plain = (value) => JSON.parse(JSON.stringify(value));

test('the values of the active profile lie over those of the site', () => {
  const observed = {
    loginPath: '/SignIn',
    portalQueryTimeZone: 'UTC',
    siteVisibility: 'public',
    headers: { page: { 'X-Site': 'site', 'X-Both': 'site' } },
    corsPages: ['/a/', '/b/'],
    profiles: {
      dev: { loginPath: '/Account/Login', headers: { page: { 'x-both': 'dev' } }, corsPages: ['/c/'] },
      test: { portalQueryTimeZone: null, headers: { page: { 'X-Site': null } } },
    },
  };
  assert.deepEqual(plain(settled(observed, null)), plain(observedConfig({ ...observed, profiles: undefined })));
  const dev = settled(observed, 'dev');
  assert.equal(dev.loginPath, '/Account/Login');
  assert.equal(dev.portalQueryTimeZone, 'UTC');
  assert.deepEqual(plain(dev.corsPages), ['/c/']);
  assert.deepEqual(Object.values(dev.headers.page), ['site', 'dev']);
  assert.equal(Object.hasOwn(dev, 'profiles'), false);
  const other = settled(observed, 'test');
  assert.equal(other.loginPath, '/SignIn');
  assert.equal(Object.hasOwn(other, 'portalQueryTimeZone'), false);
  assert.deepEqual(Object.values(other.headers.page), ['site']);
  assert.equal(observedPlace(dev, 'loginPath'), 'observed.profiles.dev.loginPath');
  assert.equal(observedPlace(dev, 'portalQueryTimeZone'), 'observed.portalQueryTimeZone');
  assert.deepEqual(plain(observedWithoutProfiles(observed)), plain(settled(observed, null)));
});

test('a profile takes the values of the one it extends', () => {
  const chain = resolveDeploymentProfiles({
    profiles: { dev: { pages: 'dev.yml' }, staging: { extends: 'dev' } },
  });
  const observed = observedConfig({
    loginPath: '/SignIn',
    profiles: { dev: { loginPath: '/dev', portalQueryTimeZone: 'UTC' }, staging: { loginPath: '/staging' } },
  });
  const staging = observedForProfile(observed, chain, 'staging');
  assert.equal(staging.loginPath, '/staging');
  assert.equal(staging.portalQueryTimeZone, 'UTC');
  assert.equal(observedPlace(staging, 'portalQueryTimeZone'), 'observed.profiles.dev.portalQueryTimeZone');
});

const inherited = {
  'pages shared across origins': [
    { siteVisibility: 'public' },
    { corsPages: ['/layout/'] },
    { siteVisibility: 'public', corsPages: ['/layout/'] },
  ],
  'the end of a wildcard exception': [
    { webApiWildcard: 'exempt' },
    { webApiWildcardExpiresAt: '2030-01-01T00:00:00Z' },
    { webApiWildcard: 'exempt', webApiWildcardExpiresAt: '2030-01-01T00:00:00Z' },
  ],
  'a read cache': [
    { webApiReadCache: { seconds: 200 } },
    { webApiReadCache: { externalUpdates: 'stale' } },
    { webApiReadCache: { seconds: 200, externalUpdates: 'stale' } },
  ],
  'Liquid rights': [
    { tablePermissionQueryPipeline: 'native-classic' },
    { liquidFetchRights: 'native-classic' },
    { tablePermissionQueryPipeline: 'native-classic', liquidFetchRights: 'native-classic' },
  ],
};
for (const [name, [parent, child, merged]] of Object.entries(inherited))
  for (const place of ['portal', 'project'])
    test(`${name} that a profile completes with its parent is valid in the ${place} settings of a project file`, async (t) => {
      const fixture = await profileFixture(t);
      const settings = { observed: { profiles: { dev: parent, staging: child } } };
      const { deploymentProfiles } = fixture;
      const config = { profiles: { dev: deploymentProfiles.profiles.dev, staging: { extends: 'dev' } } };
      const load = async (profiles) => {
        const file = path.join(fixture.root, 'mirage.project.yml');
        const portal = { id: 'contoso', source: './portal', ...(place === 'portal' ? settings : {}) };
        const shared = place === 'project' ? settings : {};
        await fs.writeFile(
          file,
          YAML.stringify({ version: 2, portals: [portal], ...shared, deploymentProfiles: { profiles } }),
        );
        return loadProjectConfig(file);
      };
      const project = await load(config.profiles);
      const observed = project.portals[0].observed ?? project.observed;
      assert.deepEqual(plain(observedForProfile(observed, project.portals[0].deploymentProfiles, 'staging')), merged);
      // Without the parent the same values are incomplete.
      await assert.rejects(
        load({ ...config.profiles, staging: deploymentProfiles.profiles.test }),
        /observed\.profiles\.staging\.\w+ (?:must be|requires|native-classic requires)/,
      );
    });

test('a value that is wrong in every profile is refused before the profiles are known', () => {
  const read = (values) => () => observedConfig({ profiles: { dev: values } });
  assert.throws(read({ webApiInnerError: 'some' }), /observed\.profiles\.dev\.webApiInnerError must be/);
  assert.throws(read({ corsPages: 'x' }), /observed\.profiles\.dev\.corsPages/);
});

test('environments that differ only in observed values need no file', async (t) => {
  const fixture = await profileFixture(t);
  const headers = (stage) => ({ headers: { webApi: { 'X-Stage': stage } } });
  const options = {
    deploymentProfiles: { default: 'east', profiles: { east: {}, west: {}, north: { extends: 'west' } } },
    observed: { profiles: { east: headers('east'), west: headers('west') } },
  };
  const stageOf = async (id) => {
    const deploymentProfiles = { ...options.deploymentProfiles, default: id };
    const { app } = await started(t, fixture, { ...options, deploymentProfiles, stateFile: null });
    const response = await fetch(`${app.url}/_api/x_samples`);
    await response.arrayBuffer();
    return response.headers.get('x-stage');
  };
  for (const [id, stage] of [
    ['east', 'east'],
    ['west', 'west'],
    ['north', 'west'],
  ])
    assert.equal(await stageOf(id), stage, id);
});

test('an unknown profile, an unknown setting and an invalid value of a profile are refused by name', () => {
  const read = (observed) => () => observedConfig(observed, 'observed', { deploymentProfiles: profiles });
  assert.throws(read({ profiles: { tset: { loginPath: '/x' } } }), /unknown deployment profile 'tset'.*test/s);
  assert.throws(read({ profiles: { dev: { loginPat: '/x' } } }), /Unknown observed\.profiles\.dev key 'loginPat'/);
  assert.throws(read({ profiles: { dev: { profiles: {} } } }), /Unknown observed\.profiles\.dev key 'profiles'/);
  assert.throws(read({ profiles: { dev: { loginPath: 3 } } }), /observed\.profiles\.dev/);
  assert.throws(read({ profiles: [] }), /must map deployment profile IDs/);
  assert.throws(read({ profiles: { dev: 'x' } }), /observed\.profiles\.dev must be an object/);
});

test('a value that a profile repeats is redundant, and the finding names its layer', () => {
  const observed = {
    loginPath: '/SignIn',
    profiles: { dev: { loginPath: '/SignIn' }, test: { loginPath: '/Account/Login' } },
  };
  const found = (id) => observedRedundancies(settled(observed, id)).filter((item) => /loginPath/.test(item.message));
  const [finding] = found('dev');
  assert.equal(finding.code, 'OBSERVED_VALUE_REDUNDANT');
  assert.equal(finding.profile, 'dev');
  assert.match(finding.message, /observed\.profiles\.dev\.loginPath/);
  assert.equal(
    found('test').some((item) => item.profile === 'test'),
    false,
  );
});

const observed = {
  loginPath: '/SignIn',
  profiles: { dev: { loginPath: '/Account/Login' }, test: { headers: { page: { 'X-Stage': 'test' } } } },
};

async function started(t, fixture, options = {}) {
  const app = ownedClose(t, await createSimulator({ ...fixture.options, observed, watch: false, ...options }));
  const call = async (method, route, body) => {
    const response = await fetch(`${app.adminOrigin}/_sim/api${route}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { app, call };
}
const pending = (diagnostics) => diagnostics.filter(({ code }) => code === 'OBSERVED_SETTINGS_RESTART_REQUIRED');

test('a switch keeps every observed value of the start until a restart, and names what differs', async (t) => {
  const fixture = await profileFixture(t);
  const { app, call } = await started(t, fixture);
  const stage = async (origin) => (await fetch(`${origin}/`)).headers.get('x-stage');
  const before = app.state().status.bootstrap;
  assert.equal(before.observed.loginPath, '/Account/Login');
  assert.deepEqual(before.observedProfiles.restartRequired, []);
  assert.equal(before.observedProfiles.profile, 'dev');
  assert.deepEqual(before.observedProfiles.settings, ['loginPath']);

  const switched = await call('PUT', '/environment/profiles', { profile: 'test' });
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  assert.equal(switched.body.profile, 'test');
  assert.deepEqual(switched.body.observed.restartRequired, ['headers', 'loginPath']);
  assert.equal(switched.body.observed.profile, 'dev', 'the profile whose values are in force');
  assert.match(
    switched.body.observed.restartReason,
    /observed\.headers and observed\.loginPath still have the values of the start with deployment profile dev: observed settings are read at the start\. Restart Mirage/,
  );
  assert.equal(await stage(app.url), null, 'no value of the new profile applies');
  assert.equal(app.state().status.bootstrap.observed.loginPath, '/Account/Login');
  const [finding] = pending((await call('GET', '/preflight')).body.diagnostics);
  assert.deepEqual(finding.settings, ['headers', 'loginPath']);
  assert.match(finding.message, /observed\.headers and observed\.loginPath.*Restart Mirage/);
  assert.equal(pending((await call('GET', '/state')).body.diagnostics).length, 1);

  const back = await call('PUT', '/environment/profiles', { profile: 'dev' });
  assert.deepEqual(back.body.observed.restartRequired, []);
  assert.equal(Object.hasOwn(back.body.observed, 'restartReason'), false);
  assert.deepEqual(pending((await call('GET', '/preflight')).body.diagnostics), []);

  await call('PUT', '/environment/profiles', { profile: 'test' });
  await app.close();
  const again = await started(t, fixture);
  assert.equal(await stage(again.app.url), 'test', 'the restart reads the pinned profile');
  const after = again.app.state().status.bootstrap;
  assert.equal(after.observed.loginPath, '/SignIn');
  assert.deepEqual(after.observedProfiles.restartRequired, []);
});

test('a switch between profiles with the same observed values asks for nothing', async (t) => {
  const fixture = await profileFixture(t);
  const { call } = await started(t, fixture, { observed: { loginPath: '/SignIn' } });
  const switched = await call('PUT', '/environment/profiles', { profile: 'test' });
  assert.equal(switched.status, 200);
  assert.equal(Object.hasOwn(switched.body, 'observed'), false);
  assert.deepEqual(pending((await call('GET', '/preflight')).body.diagnostics), []);
});

test('a switch asks for no restart because of a stated default or a value that is not used', async (t) => {
  const fixture = await profileFixture(t);
  // The site of the fixture has standard authorization, under which no record filter exists.
  const same = { webApiInnerError: 'all-errors', recordFilterDelaySeconds: 60 };
  const { call } = await started(t, fixture, { observed: { profiles: { test: same } } });
  const switched = await call('PUT', '/environment/profiles', { profile: 'test' });
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  assert.deepEqual(switched.body.observed.restartRequired, []);
  assert.deepEqual(pending((await call('GET', '/preflight')).body.diagnostics), []);
});

test('only a value with another effect on the portal is a change', () => {
  const site = (enhancedauthorization) => ({
    website: { adx_enhancedauthorization: enhancedauthorization },
    settings: {},
  });
  const changes = (before, after, portal = site(0)) =>
    observedChanges(observedConfig(before), observedConfig(after), portal);
  assert.deepEqual(changes({ recordFilterDelaySeconds: 60 }, {}), []);
  assert.deepEqual(changes({ recordFilterDelaySeconds: 60 }, {}, site(3)), ['recordFilterDelaySeconds']);
  assert.deepEqual(changes({ recordFilterDelaySeconds: 0 }, {}, site(3)), []);
  assert.deepEqual(changes({ customErrors: 'disabled' }, { customErrors: 'enabled' }), ['customErrors']);
  assert.deepEqual(changes(null, { siteVisibility: 'public' }), []);
  assert.deepEqual(changes(null, { siteVisibility: 'public', contentDeliveryNetwork: 'enabled' }), [
    'contentDeliveryNetwork',
    'siteVisibility',
  ]);
  // No default is known for this one, so a stated value is always a change.
  assert.deepEqual(changes({}, { tablePermissionOrphans: 'closed' }), ['tablePermissionOrphans']);
  // The default of this setting follows the data model, when it is known.
  const dated = (source) => ({
    ...site(0),
    dataModel: 'standard',
    platformFacts: { dataModel: { value: 'standard', source } },
  });
  assert.deepEqual(changes({}, { webFileLastModified: 'content' }, dated('configured')), []);
  assert.deepEqual(changes({}, { webFileLastModified: 'content' }, dated('default')), ['webFileLastModified']);
});

test('a value that states what the export implies is no change, and another value is', () => {
  const both = (before, after, portal) => {
    const found = observedChanges(observedConfig(before), observedConfig(after), portal);
    assert.deepEqual(observedChanges(observedConfig(after), observedConfig(before), portal), found, 'the way back');
    return found;
  };
  const stylesheet = { adx_partialurl: 'bootstrap.min.css', adx_parentpageid: 'home' };
  for (const [dataModel, implied, other] of [
    ['standard', 'keyword', 'summary'],
    ['enhanced', 'summary', 'keyword'],
  ])
    // The inferred default follows an assumed data model too.
    for (const source of ['export', 'configured', 'default']) {
      const portal = {
        format: dataModel,
        dataModel,
        settings: {},
        platformFacts: { dataModel: { value: dataModel, source } },
      };
      assert.deepEqual(both({}, { searchPage: implied }, portal), [], `${dataModel} ${source}`);
      assert.deepEqual(both({}, { searchPage: other }, portal), ['searchPage']);
      assert.deepEqual(both({ searchPage: implied }, { searchPage: other }, portal), ['searchPage']);
    }
  const site = {
    settings: { 'HTTP/Access-Control-Allow-Origin': 'https://reports.example.invalid' },
    snippets: {},
    pages: [{ id: 'home', url: '/' }],
    webFiles: [{ url: '/bootstrap.min.css', name: 'bootstrap.min.css', metadata: stylesheet }],
  };
  assert.deepEqual(both({}, { bootstrapStylesheet: 'web-file' }, site), []);
  assert.deepEqual(both({}, { bootstrapStylesheet: 'platform' }, site), ['bootstrapStylesheet']);
  const headers = (page) => ({ headers: { page } });
  const decided = { 'access-control-allow-origin': 'https://reports.example.invalid', 'x-frame-options': 'SAMEORIGIN' };
  assert.deepEqual(both({}, headers(decided), site), []);
  assert.deepEqual(both({}, headers({ ...decided, 'x-edge': 'west' }), site), ['headers']);
  assert.deepEqual(both(headers({ 'x-edge': 'west' }), headers({ 'x-edge': 'east' }), site), ['headers']);
});

test('a switch to a profile that states the search page of the data model asks for no restart', async (t) => {
  const fixture = await profileFixture(t);
  const { call } = await started(t, fixture, { observed: { profiles: { test: { searchPage: 'keyword' } } } });
  const switched = await call('PUT', '/environment/profiles', { profile: 'test' });
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  assert.deepEqual(switched.body.observed.restartRequired, []);
  assert.deepEqual(pending((await call('GET', '/preflight')).body.diagnostics), []);
});

test('a value that acts nowhere is named with the profile whose portal was read, also after a switch', async (t) => {
  const fixture = await profileFixture(t);
  const { call } = await started(t, fixture, { observed: { recordFilterDelaySeconds: 300, loginPath: '/login' } });
  const unused = async () =>
    (await call('GET', '/state')).body.diagnostics.find(({ code }) => code === 'OBSERVED_VALUE_NOT_USED');
  assert.equal((await unused()).profile, 'dev');
  await call('PUT', '/environment/profiles', { profile: 'test' });
  const after = await unused();
  assert.equal(after.profile, 'test');
  assert.match(after.message, /^observed\.recordFilterDelaySeconds has no effect with deployment profile test:/);
});

test('public visibility is redundant only when no profile that takes the value needs it', () => {
  const chain = resolveDeploymentProfiles({
    default: 'dev',
    profiles: { dev: {}, qa: { pages: 'qa.yml' }, uat: { extends: 'qa' } },
  });
  const reported = (observed, profile) =>
    observedRedundancies(
      observedForProfile(observedConfig(observed, 'observed', { deploymentProfiles: chain }), chain, profile),
    )
      .filter(({ setting }) => setting === 'siteVisibility')
      .map(({ profile: holder = 'site' }) => holder);
  const site = { siteVisibility: 'public', loginPath: '/login' };
  const pagesOf = { corsPages: ['/about/'] };
  for (const needing of [pagesOf, { contentDeliveryNetwork: 'enabled' }])
    for (const id of ['dev', 'qa', 'uat'])
      for (const active of [null, 'dev', 'qa', 'uat'])
        assert.deepEqual(
          reported({ ...site, profiles: { [id]: needing } }, active),
          [],
          `${id} needs it, ${active} is active`,
        );
  assert.deepEqual(reported({ ...site, profiles: { qa: { loginPath: '/qa' } } }, 'dev'), ['site']);
  // A profile with a value of its own does not take the one of the site, and hands its own one to the profiles below it.
  const own = { qa: { siteVisibility: 'public', ...pagesOf } };
  assert.deepEqual(reported({ ...site, profiles: own }, 'dev'), ['site']);
  assert.deepEqual(reported({ loginPath: '/login', profiles: own }, 'uat'), []);
  assert.deepEqual(
    reported({ loginPath: '/login', profiles: { qa: { siteVisibility: 'public' }, uat: pagesOf } }, 'qa'),
    [],
  );
  assert.deepEqual(reported({ loginPath: '/login', profiles: { qa: { siteVisibility: 'public' } } }, 'qa'), ['qa']);
});

test('a runtime without a saved state says that the switch does not survive the restart', async (t) => {
  const fixture = await profileFixture(t);
  const { call } = await started(t, fixture, { stateFile: null });
  await call('PUT', '/environment/profiles', { profile: 'test' });
  const [finding] = pending((await call('GET', '/preflight')).body.diagnostics);
  assert.match(finding.message, /saves no state, so set deploymentProfiles\.default/);
});

test('a start refuses observed settings of a profile that is not configured', async (t) => {
  const fixture = await profileFixture(t);
  await assert.rejects(
    createSimulator({ ...fixture.options, observed: { profiles: { staging: { loginPath: '/x' } } }, watch: false }),
    /unknown deployment profile 'staging'.*dev/s,
  );
});

test('a standalone runtime applies the values of its deployment profile', async (t) => {
  const fixture = await profileFixture(t);
  const { sourceDir, ...options } = fixture.options; // NOSONAR: a standalone host takes no portal
  const values = { profiles: { dev: { portalApplicationUser: 'Invented application' } } };
  const app = ownedClose(
    t,
    await createSimulator({ ...options, runtime: { kind: 'dataverse-api' }, observed: values, watch: false }),
  );
  const environment = await (await fetch(`${app.adminUrl.replace(/\/$/, '')}/api/environment`)).json();
  assert.deepEqual(environment.profileSelection.observed, {
    profile: 'dev',
    settings: ['portalApplicationUser'],
    profiles: values.profiles,
  });
  const report = await preflight({ ...fixture.options, observed });
  assert.deepEqual(report.sources.observedProfiles.settings, ['loginPath']);
  assert.equal(report.sources.observedProfiles.profile, 'dev');
});

/** A project whose portal, or the project itself, has the observed settings. */
async function project(t, place) {
  const fixture = await profileFixture(t);
  const file = path.join(fixture.root, 'mirage.project.yml');
  const portal = {
    id: 'contoso',
    source: './portal',
    solutions: ['core'],
    ...(place === 'portal' ? { observed } : {}),
  };
  await fs.writeFile(
    file,
    YAML.stringify({
      version: 2,
      portals: [portal],
      solutions: [{ id: 'core', root: './solution' }],
      ...(place === 'project' ? { observed } : {}),
      deploymentProfiles: fixture.deploymentProfiles,
    }),
  );
  return { fixture, file };
}

async function command(cwd, ...args) {
  let text = '';
  const status = await runMirageCommand(args, {
    cwd,
    stdout: { write: (part) => (text += part) },
    stderr: { write: () => true },
  });
  return { status, text };
}

for (const place of ['portal', 'project'])
  test(`the ${place} settings of a project file have values per profile`, async (t) => {
    const { fixture, file } = await project(t, place);
    const inspected = await command(fixture.root, 'inspect', '--project', file, '--json');
    assert.equal(inspected.status, 0, inspected.text);
    const [portal] = JSON.parse(inspected.text).portals;
    assert.equal(portal.observedProfiles.profile, 'dev');
    assert.deepEqual(portal.observedProfiles.profiles, observed.profiles);
    const checked = await command(fixture.root, 'preflight', '--project', file);
    assert.equal(checked.status, 0, checked.text);
    assert.match(
      checked.text,
      /Observed settings per deployment profile: dev \(active\): loginPath \/Account\/Login; test: headers/,
    );
    await fs.writeFile(
      file,
      (await fs.readFile(file, 'utf8')).replace(/^( +)test:\n +headers:/m, '$1tset:\n$1  headers:'),
    );
    await assert.rejects(loadProjectConfig(file), /unknown deployment profile 'tset'/);
  });

test('--fail-on fails inspect and preflight on findings, and --strict does not', async (t) => {
  const { fixture, file } = await project(t, 'portal');
  const text = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, text.replace('loginPath: /Account/Login', 'loginPath: /SignIn'));
  const run = async (...args) => {
    const { status, text: output } = await command(fixture.root, ...args, '--project', file, '--json');
    return { status, report: JSON.parse(output) };
  };
  const advisory = await run('preflight');
  assert.ok(advisory.report.diagnostics.some(({ code }) => code === 'OBSERVED_VALUE_REDUNDANT'));
  assert.equal(advisory.status, 0);
  assert.equal(Object.hasOwn(advisory.report, 'failOn'), false);
  assert.equal((await run('preflight', '--strict')).status, 0, '--strict looks at requirements only');
  const failed = await run('preflight', '--fail-on', 'hint');
  assert.equal(failed.status, 1);
  assert.equal(failed.report.ok, false);
  assert.equal(failed.report.summary.blocking, 0);
  assert.deepEqual(failed.report.failOn, { severity: 'hint', findings: failed.report.diagnostics.length });
  assert.equal((await run('preflight', '--fail-on', 'error')).status, 0);
  assert.equal((await run('preflight', '--fail-on', 'none')).status, 0);
  await fs.writeFile(
    path.join(fixture.sourceDir, 'web-templates/Broken.webtemplate.yml'),
    'adx_webtemplateid: broken\nadx_name: [',
  );
  const inspected = await run('inspect');
  const severities = [
    inspected.report.diagnostics,
    ...inspected.report.portals.map((portal) => portal.diagnostics),
  ].flat();
  assert.ok(severities.length, 'the unreadable record is reported');
  const strict = await run('inspect', '--fail-on', 'hint');
  assert.equal(strict.status, 1);
  assert.equal(strict.report.failOn.findings, severities.length + inspected.report.solutionDiagnostics.length);
});

test('--fail-on refuses another word', async (t) => {
  const { fixture, file } = await project(t, 'portal');
  const refused = await command(fixture.root, 'preflight', '--project', file, '--fail-on', 'fatal', '--json');
  assert.equal(refused.status, 2);
  assert.match(refused.text, /--fail-on/);
});
