// @test-kind contract: an observed setting that Mirage no longer has is refused wherever a configuration can state it, with one sentence that says to delete the line (docs/configuration.md "What the recordings show"); Doctor and a start agree
import test from 'node:test';
import assert from 'node:assert/strict';
import { observedConfig, loadProjectConfig } from '../mirage/lib/project-config.mjs';
import { OBSERVED_CHOICES, REMOVED_SETTINGS } from '../mirage/lib/observed-choices.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';

const SITE = ['--config', 'paqvilo.config.yml', '--site', 'contoso'];
const CATALOGUE = 'sites.contoso.mirage.observed';
const refusal = (...names) =>
  `Mirage no longer has ${names.join(', ')}: it always answers as the recorded sites do. Delete ${names.length > 1 ? 'these lines' : 'the line'}.`;
const site = (mirage, defaults) => ({
  ...contosoCatalogue({ port: 0, ...mirage }),
  ...(defaults ? { defaults: { mirage: defaults } } : {}),
});

test('every removed setting is refused, whatever its value', () => {
  for (const name of REMOVED_SETTINGS) {
    assert.ok(!Object.hasOwn(OBSERVED_CHOICES, name), name);
    for (const value of ['any', null, { a: 1 }]) {
      assert.throws(() => observedConfig({ [name]: value }), { message: refusal(`observed.${name}`) });
      assert.throws(() => observedConfig({ profiles: { dev: { [name]: value } } }), {
        message: refusal(`observed.profiles.dev.${name}`),
      });
    }
  }
  // One start names all of them, also beside a key that never was a setting.
  assert.throws(() => observedConfig({ redirect301: 'temporary', loginPth: '/', webApiApply: 'local' }), {
    message: refusal('observed.redirect301', 'observed.webApiApply'),
  });
});

test('the response of server logic and the trigger schema of a flow are no choice of a site', () => {
  assert.throws(() => observedConfig({ powerPagesFlowTriggerSchema: 'enforced', serverLogicResponse: 'hosted' }), {
    message: refusal('observed.powerPagesFlowTriggerSchema', 'observed.serverLogicResponse'),
  });
});

test('a project file, its local file and its profile values are refused', async (t) => {
  const folder = smallPortal(t);
  const removed = { observed: { redirect301: 'temporary' } };
  const project = (settings) =>
    folder.write('site.project.yml', { version: 2, portals: [{ id: 'web', path: './portal' }], ...settings });
  const refused = (file, name) =>
    assert.rejects(loadProjectConfig(file), (error) => error.message.endsWith(`: ${refusal(name)}`));
  await refused(project(removed), 'observed.redirect301');
  const deploymentProfiles = { default: 'dev', profiles: { dev: {} } };
  const profiled = project({ deploymentProfiles, observed: { profiles: { dev: removed.observed } } });
  await refused(profiled, 'observed.profiles.dev.redirect301');
  const clean = project({});
  await loadProjectConfig(clean);
  folder.write('site.project.local.yml', removed);
  await refused(clean, 'observed.redirect301');
});

test('Doctor and the start commands refuse it in the catalogue, its defaults, its personal file and its profiles', async (t) => {
  const removed = { observed: { redirect301: 'temporary', loginPath: '/login' } };
  const deploymentProfiles = { default: 'dev', profiles: { dev: {} } };
  const profiles = { dev: { redirect301: 'temporary' } };
  for (const [catalogue, personal, key] of [
    [site(removed), null, 'redirect301'],
    [site({}, removed), null, 'redirect301'],
    [site({ observed: { loginPath: '/login' } }), { sites: { contoso: { mirage: removed } } }, 'redirect301'],
    [site({ deploymentProfiles, observed: { profiles } }), null, 'profiles.dev.redirect301'],
  ]) {
    const folder = smallPortal(t, { catalogue });
    if (personal) folder.write('paqvilo.config.local.yml', personal);
    const doctor = await folder.hosted('lense', 'doctor', ...SITE, '--settings', '--json');
    const { mirage } = JSON.parse(doctor.stdout).reports[0];
    assert.deepEqual(
      mirage.errors.map((error) => error.message ?? error).filter((message) => message.includes('redirect301')),
      [`Mirage observed behaviour: ${refusal(`${CATALOGUE}.${key}`)}`],
    );
    // The removal of another line is not what a start refuses.
    for (const { setting, without } of mirage.settings.settings)
      assert.doesNotMatch(without?.invalid ?? '', /redirect301/, setting);
    for (const command of ['preflight', 'inspect']) {
      const { status, stdout, stderr } = await folder.hosted('mirage', command, ...SITE);
      assert.notEqual(status, 0, command);
      assert.ok((stdout + stderr).includes(refusal(`observed.${key}`)), `${command}: ${stdout}${stderr}`);
    }
  }
});
