// @test-kind contract: --deployment-profile of inspect and preflight reads the site with that profile, its corrections and its observed values, and a runtime follows one profile for both (mirage/docs/deployment-profiles.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { hostedCli } from '../../test/helpers/cli-host.mjs';
import { resolveCorrections } from '../lib/corrections-settings.mjs';
import { preflight } from '../lib/preflight.mjs';
import { createSimulator } from '../server.mjs';
import { correctionsSite, entry } from './support/corrections-site.mjs';

const dialog = { target: { contentsnippet: 'Site/SignIn/DialogEnabled' }, set: 'corrected' };
const ENTRIES = [
  entry({ ...dialog, id: 'on-dev', profiles: ['dev'], expect: 'dev' }),
  entry({ ...dialog, id: 'on-test', profiles: ['test'], expect: 'test' }),
];
const observed = { loginPath: '/SignIn', profiles: { test: { loginPath: '/test-signin' } } };

async function project(t, mirage = { observed }) {
  const site = await correctionsSite(t);
  await site.writeCorrections(ENTRIES);
  await site.catalogue(mirage);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PAQVILO|GIT)_/.test(key)));
  const cli = async (command, ...args) => {
    const result = await hostedCli(['mirage', command, ...args], { cwd: site.root, env, signal: t.signal });
    return { ...result, text: result.stdout + result.stderr, json: () => JSON.parse(result.stdout) };
  };
  return { ...site, cli };
}
const applied = ({ corrections }) => corrections.applied;

test('inspect and preflight read the site with the named profile', async (t) => {
  const { cli } = await project(t);
  for (const command of ['inspect', 'preflight']) {
    const read = async (...args) => {
      const report = (await cli(command, '--site', 'contoso', '--json', ...args)).json();
      return [applied(report), (report.observedProfiles ?? report.sources.observedProfiles).profile];
    };
    assert.deepEqual(await read(), [['on-dev'], 'dev'], command);
    assert.deepEqual(await read('--deployment-profile', 'test'), [['on-test'], 'test'], command);
    assert.deepEqual(await read('--deployment-profile', 'test', '--corrections', 'none'), [[], 'test'], command);
    const unknown = await cli(command, '--site', 'contoso', '--deployment-profile', 'tset');
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.text, /Unknown deployment profile .*tset.*Close matches: test/, command);
  }
  const { profileSelection } = (
    await cli('inspect', '--site', 'contoso', '--json', '--deployment-profile', 'test')
  ).json();
  assert.equal(profileSelection.profile, 'test');
  assert.equal(profileSelection.default, 'dev', 'the configured default stays as it is');
  assert.match(
    (await cli('preflight', '--site', 'contoso', '--deployment-profile', 'test')).stdout,
    /^Deployment profile: test$/m,
  );
});

test('a project keeps its link and reads every portal with the named profile', async (t) => {
  const { cli, write, deploymentProfiles } = await project(t, { project: 'mirage.project.yml' });
  await write('mirage.project.yml', {
    version: 2,
    observed,
    corrections: 'corrections/site.yml',
    deploymentProfiles: { default: 'dev', ...deploymentProfiles },
    solutions: [{ id: 'contoso', path: 'solution' }],
    portals: [
      { id: 'orders', path: 'portal' },
      { id: 'second', path: 'portal' },
    ],
  });
  const { portals } = (await cli('inspect', '--site', 'contoso', '--json', '--deployment-profile', 'test')).json();
  assert.deepEqual(
    portals.map((portal) => [
      portal.id,
      portal.profileSelection.profile,
      applied(portal),
      portal.observedProfiles.profile,
    ]),
    [
      ['orders', 'test', ['on-test'], 'test'],
      ['second', 'test', ['on-test'], 'test'],
    ],
  );
  const checked = (
    await cli('preflight', '--project', 'mirage.project.yml', '--json', '--deployment-profile', 'test')
  ).json();
  assert.deepEqual(applied(checked), ['on-test']);
});

test('without configured profiles the option names a profile of the export', async (t) => {
  const { cli, write } = await project(t, { corrections: undefined, deploymentProfiles: undefined });
  await write('portal/deployment-profiles/own.deployment.yml', {});
  for (const command of ['inspect', 'preflight']) {
    const own = await cli(command, '--site', 'contoso', '--deployment-profile', 'own', '--json');
    assert.equal(own.status, 0, own.text);
    const none = await cli(command, '--site', 'contoso', '--deployment-profile', 'none');
    assert.notEqual(none.status, 0);
    assert.match(none.text, /none/);
  }
});

test('preflight names the option for a deployment profile that is given as a startup profile', async (t) => {
  const { cli } = await project(t);
  const refused = await cli('preflight', '--site', 'contoso', '--profile', 'test');
  assert.equal(refused.status, 2);
  assert.match(
    refused.text,
    /Unknown Mirage startup profile .*test.*--deployment-profile selects a deployment profile/,
  );
  assert.match(
    (await cli('preflight', '--help')).stdout,
    /--profile NAME {2}Catalogue startup profile .*--deployment-profile/,
  );
});

test('the profile of a preflight wins over the pinned one and keeps the pinned switch of the corrections', async (t) => {
  const site = await project(t);
  const stateFile = await site.write(
    'state/state.json',
    JSON.stringify({ simulator: { deploymentProfilePin: { profile: 'dev', corrections: 'none' } } }),
  );
  const read = async (options) => {
    const report = await preflight({
      sourceDir: site.sourceDir,
      projectRoot: site.root,
      solutionRoots: [],
      deploymentProfiles: { default: 'dev', ...site.deploymentProfiles },
      corrections: resolveCorrections('corrections/site.yml', site.root),
      observed,
      stateFile,
      ...options,
    });
    return [report.sources.deploymentProfile, report.corrections.apply, applied(report)];
  };
  assert.deepEqual(await read({}), ['dev', 'none', []]);
  assert.deepEqual(await read({ selectedProfile: 'test' }), ['test', 'none', []]);
  await assert.rejects(read({ deploymentProfile: 'own' }), /not both/, 'a configuration that has both kinds');
});

test('a runtime takes corrections and observed values from the profile that is pinned', async (t) => {
  const site = await project(t);
  const start = () =>
    createSimulator({
      sourceDir: site.sourceDir,
      projectRoot: site.root,
      stateFile: path.join(site.root, 'state/state.json'),
      deploymentProfiles: { default: 'dev', ...site.deploymentProfiles },
      corrections: resolveCorrections('corrections/site.yml', site.root),
      observed,
      port: 0,
      watch: false,
    });
  let app = await start();
  site.onCleanup(() => app.close());
  const pin = async (body) => {
    const response = await fetch(`${app.url}/_sim/api/environment/profiles`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const status = () => app.state({ summary: true }).status;
  assert.deepEqual(status().corrections.applied, ['on-dev']);
  assert.deepEqual((await pin({ profile: 'test' })).observed.restartRequired, ['loginPath']);
  assert.deepEqual(status().corrections.applied, ['on-test'], 'corrections follow at once');
  const switched = await pin({ corrections: 'none' });
  assert.equal(switched.profile, 'test');
  assert.deepEqual(switched.observed.restartRequired, ['loginPath'], 'the switch keeps the notice');
  await app.close();
  app = await start();
  const { bootstrap, corrections } = status();
  assert.equal(bootstrap.observedProfiles.profile, 'test');
  assert.deepEqual(bootstrap.observedProfiles.restartRequired, []);
  assert.equal(corrections.apply, 'none');
});
