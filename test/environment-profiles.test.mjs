// @test-kind contract: an environment that names a deployment profile nobody declares is a finding of Doctor and of init --check (docs/configuration.md, "environments.<name>"); every name is invented
import test from 'node:test';
import assert from 'node:assert/strict';
import { git } from './fixture.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';
import { SetupStore } from '../lense/setup/store.mjs';
import { configuredProfiles } from '../lense/analysis/settings-profile.mjs';
import { loadProjectConfig } from '../mirage/lib/project-settings.mjs';

const CATALOGUE = ['--config', 'paqvilo.config.yml'];
const environment = (deploymentProfile) => ({ url: 'https://contoso.example.invalid', deploymentProfile });
const messageOf = (name, profile, choices = '') =>
  `sites.contoso.environments.${name}.deploymentProfile names '${profile}', but the export has no deployment-profiles/${profile}.deployment.yml and the site configures no such deployment profile.${choices}`;

/** Doctor is ready only where the sources are committed. */
function commit({ directory }) {
  git(directory, 'init', '-b', 'main');
  git(directory, 'add', '.');
  git(directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Sources');
}

/** What both checks say about the site, and how Doctor judges it. */
async function checks(folder, ...options) {
  const doctor = await folder.hosted('lense', 'doctor', ...CATALOGUE, '--site', 'contoso', '--json', ...options);
  const [report] = JSON.parse(doctor.stdout).reports;
  const check = await folder.hosted('init', '--check', ...CATALOGUE, '--json');
  const isOurs = ({ code }) => code === 'ENVIRONMENT_PROFILE_UNDECLARED';
  return {
    report,
    found: [...(report.findings ?? []), ...report.errors].filter(isOurs),
    todo: JSON.parse(check.stdout).todo.filter(({ text }) => text.includes('.deploymentProfile names ')),
  };
}

test('an undeclared profile is reported for every environment, with the names there are', async (t) => {
  const environments = { dev: environment('dev'), uat: environment('uta'), prod: environment('produktion') };
  const profiles = { default: 'dev', profiles: { dev: {}, uat: {} } };
  const folder = smallPortal(t, {
    catalogue: contosoCatalogue({ port: 0, deploymentProfiles: profiles }, environments),
  });
  folder.write('portal/deployment-profiles/live.deployment.yml', 'adx_sitesetting: []\n');
  commit(folder);
  const { report, found, todo } = await checks(folder);
  const messages = found.map(({ message }) => message);
  assert.equal(messages.length, 2);
  assert.ok(messages[0].startsWith(messageOf('uat', 'uta')), messages[0]);
  assert.ok(messages[1].startsWith(messageOf('prod', 'produktion')), messages[1]);
  for (const message of messages) assert.match(message, /live, dev, uat|dev, live, uat|dev, uat, live/);
  assert.deepEqual(
    found.map(({ severity, environment: name, profile }) => [severity, name, profile]),
    [
      ['warning', 'uat', 'uta'],
      ['warning', 'prod', 'produktion'],
    ],
  );
  assert.deepEqual([report.ready, report.errors], [true, []]);
  assert.deepEqual(
    todo.map(({ kind, text }) => [kind, text]),
    messages.map((text) => ['selection', text]),
  );
  assert.ok(todo[0].line < todo[1].line, 'each finding has the line of its environment');
});

test('Setup shows the same finding as a warning and stays ready', async (t) => {
  const environments = { dev: 'https://contoso.example.invalid', uat: environment('uta') };
  const folder = smallPortal(t, { catalogue: contosoCatalogue({ port: 0 }, environments) });
  const snapshot = () => new SetupStore({ directory: folder.directory, processEnv: {} }).snapshot();
  const [doctor] = (await checks(folder)).found;
  const warned = await snapshot();
  assert.deepEqual(warned.findings, [
    { code: doctor.code, severity: 'warning', site: 'contoso', message: doctor.message, section: '#environments' },
  ]);
  assert.equal(warned.ready, true);
  // Any other finding still blocks.
  const broken = { dev: 'https://placeholder.powerappsportals.com', uat: environment('uta') };
  folder.write('paqvilo.config.yml', { ...contosoCatalogue({ port: 0 }, broken), defaultSite: 'absent' });
  const blocked = await snapshot();
  assert.equal(blocked.ready, false, JSON.stringify(blocked.findings));
});

test('with --strict Doctor is not ready, and --env checks that environment alone', async (t) => {
  const environments = { dev: 'https://contoso.example.invalid', uat: environment('uta') };
  const folder = smallPortal(t, { catalogue: contosoCatalogue({ port: 0 }, environments) });
  commit(folder);
  const strict = await checks(folder, '--strict');
  assert.deepEqual([strict.report.ready, strict.report.errors], [false, strict.found]);
  assert.deepEqual(
    strict.found.map(({ severity, message }) => [severity, message]),
    [['error', messageOf('uat', 'uta')]],
  );
  assert.deepEqual((await checks(folder, '--env', 'dev')).found, []);
  assert.equal((await checks(folder, '--env', 'uat')).found.length, 1);
});

test('a profile of the export, of the catalogue or of the linked project file is declared', async (t) => {
  const environments = {
    dev: environment('dev'),
    uat: environment('UAT.deployment.yml'),
    bare: 'https://contoso.example.invalid',
  };
  const folder = smallPortal(t, {
    catalogue: contosoCatalogue({ port: 0, project: 'site.project.yml' }, environments),
  });
  folder.write('portal/deployment-profiles/uat.deployment.yml', 'adx_sitesetting: []\n');
  const project = (settings) =>
    folder.write('site.project.yml', { version: 2, portals: [{ id: 'web', path: './portal' }], ...settings });
  project({ deploymentProfiles: { profiles: { dev: {} } } });
  const declared = await checks(folder);
  assert.deepEqual([declared.found, declared.todo], [[], []]);
  project({});
  assert.deepEqual(
    (await checks(folder)).found.map(({ profile }) => profile),
    ['dev'],
  );
});

test('a linked portal keeps its deployment profiles and both path bases for every source spelling', async (t) => {
  const project = 'site.project.yml';
  const folder = smallPortal(t, {
    catalogue: contosoCatalogue({ port: 0, project }, { dev: environment('dev') }),
  });
  folder.write('other/website.yml', 'adx_name: Other\n');
  const dev = { pages: { source: 'dev.yml' }, environmentVariables: { sourceRoot: 'variables.json' } };
  for (const key of ['source', 'sourceDir', 'path']) {
    const main = { id: 'web', [key]: './portal', deploymentProfiles: { profiles: { dev } } };
    const value = { version: 2, portals: [{ id: 'other', path: './other' }, main] };
    const file = folder.write(project, value);
    const { found, todo } = await checks(folder);
    assert.deepEqual([found, todo], [[], []], key);
    const expected = (await loadProjectConfig(file)).portals[1].deploymentProfiles;
    const cfg = { sourceDir: folder.file('portal') };
    assert.deepEqual(configuredProfiles(cfg, { base: folder.directory, value }), expected, key);
  }
});

test('an accepted finding stays visible and fails nothing', async (t) => {
  const environments = { uat: environment('uta') };
  const mirage = { port: 0, acceptedFindings: 'accepted.json' };
  const folder = smallPortal(t, { catalogue: contosoCatalogue(mirage, environments) });
  folder.write('accepted.json', {
    acceptedFindings: [
      {
        id: 'uat-profile',
        commands: ['doctor'],
        code: 'ENVIRONMENT_PROFILE_UNDECLARED',
        resource: 'uta',
        reason: 'Invented reason',
      },
    ],
  });
  commit(folder);
  const { report, found } = await checks(folder, '--strict');
  assert.equal(report.ready, true, JSON.stringify(report.errors));
  assert.equal(found[0].accepted.reason, 'Invented reason');
});
