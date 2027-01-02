// @test-kind contract: a deployment profile that extends another takes its files first (mirage/docs/deployment-profiles.md, "Extend a profile")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { loadCatalogue, loadConfig } from '../../lense/config.mjs';
import { initProject } from '../../lense/commands/mirage.mjs';
import {
  deploymentProfilesStatus,
  deploymentProfilesSummary,
  extendedProfiles,
  loadDeploymentProfiles,
  resolveDeploymentProfiles,
} from '../lib/deployment-profiles.mjs';
import { importPortal } from '../lib/importer.mjs';
import { loadProjectConfig } from '../lib/project-config.mjs';
import { createSimulator } from '../server.mjs';
import { profileFixture } from './fixtures/deployment-profiles.mjs';

const settings = (variables, references) => ({
  EnvironmentVariables: Object.entries(variables).map(([SchemaName, Value]) => ({ SchemaName, Value })),
  ConnectionReferences: Object.entries(references).map(([LogicalName, ConnectionId]) => ({
    LogicalName,
    ConnectionId,
    ConnectorId: '/providers/Microsoft.PowerApps/apis/shared_sample',
  })),
});

/** The fixture with the profile `staging`, which extends `dev` with one file for each section. */
async function extending(t) {
  const fixture = await profileFixture(t);
  const write = (name, value) => fs.writeFile(path.join(fixture.root, name), JSON.stringify(value));
  await write('profiles/staging.json', {
    adx_contentsnippet: [{ adx_contentsnippetid: 'greeting', adx_value: 'Staging' }],
  });
  await write(
    'profiles/staging-settings.json',
    settings({ sample_Url: 'staging variable' }, { sample_Extra: 'extra' }),
  );
  fixture.deploymentProfiles.profiles.staging = {
    extends: 'dev',
    pages: 'profiles/staging.json',
    environmentVariables: 'profiles/staging-settings.json',
    connectionReferences: 'profiles/staging-settings.json',
  };
  return { ...fixture, write, file: (name) => path.join(fixture.root, name) };
}

/** The code and message with which the profiles are refused. */
function refusal(profiles) {
  try {
    resolveDeploymentProfiles({ profiles });
  } catch ({ code, message }) {
    return `${code}: ${message}`;
  }
  return null;
}

test('in every section the files of the parent come first, then those of the profile', async (t) => {
  const { deploymentProfiles, root, file } = await extending(t);
  const config = resolveDeploymentProfiles(deploymentProfiles, root);
  assert.deepEqual(Object.entries(config.profiles.staging), [
    ['pages', [file('profiles/dev.yml'), file('profiles/staging.json')]],
    ['environmentVariables', [file('profiles/dev-settings.json'), file('profiles/staging-settings.json')]],
    ['connectionReferences', [file('profiles/dev-settings.json'), file('profiles/staging-settings.json')]],
  ]);
  const active = await loadDeploymentProfiles(config, { profile: 'staging' });
  assert.equal(active.environmentVariables.sample_Url, 'staging variable');
  assert.deepEqual(active.connectionReferences.map(({ logicalName }) => logicalName).toSorted(), [
    'sample_Api',
    'sample_Extra',
  ]);
});

test('null drops the files of the parent in that section only', async (t) => {
  const { deploymentProfiles, root, file } = await extending(t);
  for (const section of ['pages', 'environmentVariables', 'connectionReferences']) {
    const { profiles } = resolveDeploymentProfiles(
      { profiles: { ...deploymentProfiles.profiles, staging: { extends: 'dev', [section]: null } } },
      root,
    );
    assert.equal(profiles.staging[section], undefined);
    assert.equal(Object.keys(profiles.staging).length, 2);
    if (section !== 'pages') assert.equal(profiles.staging.pages, file('profiles/dev.yml'));
  }
  assert.match(refusal({ dev: { pages: null } }), /pages/);
  assert.match(
    refusal({ dev: { pages: 'a.yml' }, staging: { extends: 'dev', pages: null } }),
    /at least one file mapping/,
  );
});

test('an unknown parent, a cycle and a parent that is no ID are refused', () => {
  const pages = 'a.yml';
  assert.match(
    refusal({ dev: { pages }, test: { extends: 'live' } }),
    /^InvalidDeploymentProfile: .*test\.extends names the unknown profile 'live'\. Profiles: dev, test\./,
  );
  assert.match(
    refusal({ dev: { extends: 'test', pages }, test: { extends: 'dev' } }),
    /^InvalidDeploymentProfile: .*test\.extends forms a cycle: dev -> test -> dev\./,
  );
  assert.match(refusal({ dev: { extends: 'dev', pages } }), /forms a cycle: dev -> dev\./);
  assert.match(refusal({ dev: { extends: ['test'], pages } }), /must be the ID of another profile/);
});

test('extendedProfiles names every ancestor, nearest first, also after the profiles are resolved again', () => {
  const declared = {
    profiles: { base: { pages: 'a.yml' }, dev: { extends: 'base', pages: 'b.yml' }, staging: { extends: 'dev' } },
  };
  const config = resolveDeploymentProfiles(declared, '/sample');
  const again = resolveDeploymentProfiles(config, '/elsewhere');
  for (const resolved of [config, again]) {
    assert.deepEqual(extendedProfiles(resolved, 'staging'), ['dev', 'base']);
    assert.deepEqual(extendedProfiles(resolved, 'dev'), ['base']);
    assert.deepEqual(extendedProfiles(resolved, 'base'), []);
    assert.deepEqual(extendedProfiles(resolved, 'unknown'), []);
  }
  assert.deepEqual(again.profiles.staging.pages, config.profiles.staging.pages);
  assert.equal(again.profiles.staging.pages.length, 2);
});

test('a personal profile extends a shared one of any part of the catalogue and can be the default', async (t) => {
  const { root, file } = await extending(t);
  const shared = (defaults) => ({
    ...(defaults
      ? { defaults: { mirage: { deploymentProfiles: { profiles: { dev: { pages: 'profiles/dev.yml' } } } } } }
      : {}),
    sites: {
      sample: {
        source: 'portal',
        environments: { dev: 'http://127.0.0.1:8787' },
        mirage: defaults
          ? {}
          : { deploymentProfiles: { default: 'dev', profiles: { dev: { pages: 'profiles/dev.yml' } } } },
      },
    },
  });
  const personal = (staging) => ({
    sites: { sample: { mirage: { deploymentProfiles: { default: 'mine', profiles: { mine: staging } } } } },
  });
  const load = async (catalogue, local) => {
    await fs.writeFile(file('paqvilo.config.yml'), JSON.stringify(catalogue));
    await fs.writeFile(file('paqvilo.config.local.yml'), JSON.stringify(local));
    return (await loadConfig({ config: file('paqvilo.config.yml'), site: 'sample' })).mirageConfig.deploymentProfiles;
  };
  for (const inDefaults of [false, true]) {
    const config = await load(shared(inDefaults), personal({ extends: 'dev', pages: 'profiles/staging.json' }));
    assert.equal(config.default, 'mine');
    assert.deepEqual(config.profiles.mine.pages, [file('profiles/dev.yml'), file('profiles/staging.json')]);
    assert.deepEqual(extendedProfiles(config, 'mine'), ['dev']);
  }
  const dropped = await load(
    shared(false),
    personal({ extends: 'dev', pages: null, environmentVariables: 'profiles/staging-settings.json' }),
  );
  assert.equal(dropped.profiles.mine.pages, undefined);
  await fs.writeFile(file('paqvilo.config.local.yml'), JSON.stringify(personal({ extends: 'absent' })));
  assert.throws(
    () => loadCatalogue({ config: file('paqvilo.config.yml') }),
    /sites\.sample\.mirage\.deploymentProfiles\.profiles\.mine\.extends names the unknown profile 'absent'/,
  );
  assert.ok(root);
});

test('mirage init writes a profile with its parent, its own files and what it drops', async (t) => {
  const { deploymentProfiles, root, sourceDir, solutionRoots, file } = await extending(t);
  deploymentProfiles.profiles.staging.connectionReferences = null;
  const config = resolveDeploymentProfiles(deploymentProfiles, root);
  const project = file('generated/project.yml');
  await initProject({
    siteName: 'sample',
    envName: 'dev',
    sourceDir,
    stateDir: file('.paqvilo'),
    configFile: file('paqvilo.config.yml'),
    configDir: root,
    origin: 'http://localhost',
    mirageConfig: { project, solutionRoots, deploymentProfiles: config },
  });
  const text = await fs.readFile(project, 'utf8');
  assert.match(text, /extends: dev/);
  assert.match(text, /connectionReferences: null/);
  assert.equal(text.match(/dev\.yml/g).length, 1, 'the files of the parent are written once');
  const [portal] = (await loadProjectConfig(project)).portals;
  assert.deepEqual(portal.deploymentProfiles.profiles.staging, config.profiles.staging);
  assert.deepEqual(extendedProfiles(portal.deploymentProfiles, 'staging'), ['dev']);
});

test('the summary and the status of a profile name what it extends', async (t) => {
  const { deploymentProfiles, root } = await extending(t);
  const config = resolveDeploymentProfiles(deploymentProfiles, root);
  const summary = deploymentProfilesSummary(config, await loadDeploymentProfiles(config));
  const status = await deploymentProfilesStatus(config);
  for (const { profiles } of [summary, status])
    assert.deepEqual(
      profiles.map(({ id, extends: ancestors }) => [id, ancestors]),
      [
        ['dev', undefined],
        ['test', undefined],
        ['staging', ['dev']],
      ],
    );
  assert.equal(status.profiles[2].files.length, 6);
  assert.equal(status.profiles[2].valid, true);
});

test('a switch in the administration applies, pins and fingerprints the files of the parent', async (t) => {
  const fixture = await extending(t);
  // Only the parent sets this variable, and only its file changes below.
  await fixture.write('profiles/staging-settings.json', settings({}, {}));
  await fixture.write('profiles/staging.json', {});
  const options = { ...fixture.options, deploymentProfiles: fixture.deploymentProfiles, watch: false };
  const start = async () => {
    const app = await createSimulator(options);
    fixture.onCleanup(() => app.close());
    return app;
  };
  const app = await start();
  const response = await fetch(`${app.url}/_sim/api/environment/profiles`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ profile: 'staging' }),
  });
  assert.equal(response.status, 200);
  const selection = await response.json();
  assert.equal(selection.profile, 'staging');
  assert.equal(selection.pinned, true);
  assert.deepEqual(selection.profiles.find(({ id }) => id === 'staging').extends, ['dev']);
  assert.equal(app.portal.snippets.Greeting, 'Development');
  assert.equal(app.state().data.environmentvariablevalue[0].value, 'dev variable');
  const fingerprint = async ({ url }) => (await (await fetch(`${url}/_sim/api/status`)).json()).sourceFingerprint;
  const before = await fingerprint(app);
  await app.close();

  await fixture.write('profiles/dev-settings.json', settings({ sample_Url: 'changed' }, {}));
  const restarted = await start();
  assert.equal(restarted.state().status.profileSelection.profile, 'staging', 'the pin is restored');
  assert.equal(restarted.state().data.environmentvariablevalue[0].value, 'changed');
  assert.notEqual(await fingerprint(restarted), before);
});

test('a profile that names a record the export lacks is an error finding with the record and the file', async (t) => {
  const { sourceDir, file, write } = await extending(t);
  await write('profiles/staging.json', {
    adx_sitesetting: [{ adx_sitesettingid: 'gone', adx_name: 'Sample/Gone', adx_value: '1' }],
  });
  const { diagnostics } = await importPortal(sourceDir, {
    deploymentProfile: 'staging',
    deploymentProfileFile: file('profiles/staging.json'),
  });
  const found = diagnostics.find(({ code }) => code === 'DEPLOYMENT_PROFILE_TARGET_UNRESOLVED');
  assert.equal(found.severity, 'error');
  assert.deepEqual([found.entity, found.id, found.name], ['adx_sitesetting', 'gone', 'Sample/Gone']);
  assert.equal(found.file, file('profiles/staging.json'));
  assert.match(found.message, /adx_sitesetting gone is not in the export/);
});
