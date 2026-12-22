// @test-kind contract: preflight imports the portal with the active deployment profile, as a start does (mirage/docs/deployment-profiles.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { preflight } from '../lib/capability-report.mjs';
import { profileFixture } from './fixtures/deployment-profiles.mjs';

async function site(t) {
  const fixture = await profileFixture(t);
  await fs.writeFile(
    path.join(fixture.sourceDir, 'web-pages/About.webpage.yml'),
    'adx_webpageid: about\nadx_name: About\nadx_partialurl: about\nadx_parentpageid: home\nadx_pagetemplateid: main',
  );
  const check = async (pages, { text, ...options } = {}) => {
    if (text !== undefined) await fs.writeFile(path.join(fixture.root, pages), text);
    return preflight({
      sourceDir: fixture.sourceDir,
      projectRoot: fixture.root,
      solutionRoots: fixture.solutionRoots,
      deploymentProfiles: { default: 'dev', profiles: { dev: { pages } } },
      scenario: { id: 'about', requires: ['webpage:about'] },
      ...options,
    });
  };
  return { ...fixture, check };
}
const about = (report) => report.requirements.find((row) => row.id === 'webpage:about')?.status;
const HIDE = `{ adx_webpage: [{ adx_webpageid: 'about', statecode: 1 }] }`;

test('preflight refuses a pages module that a start refuses, naming the module and its error', async (t) => {
  const { check } = await site(t);
  const failures = {
    'throws when it is loaded': [`throw new Error('boom');`, /overlay\.mjs could not be loaded: boom/],
    'throws when it is called': [`export default () => { throw new Error('boom'); };`, /overlay\.mjs failed: boom/],
    'reads a template the portal lacks': [
      `export default ({ portal }) => ({ adx_webtemplate: [{ adx_webtemplateid: portal.templates.gone.id }] });`,
      /overlay\.mjs failed: Cannot read properties of undefined/,
    ],
    'exports no function': [`export default 1;`, /overlay\.mjs/],
    'returns no patches': [`export default () => 'none';`, /overlay\.mjs|dev/],
  };
  let count = 0;
  for (const [name, [text, message]] of Object.entries(failures))
    await assert.rejects(check(`profiles/${++count}-overlay.mjs`, { text }), message, name);
});

test('preflight reports the portal as the pages files of the active profile leave it', async (t) => {
  const { check } = await site(t);
  const module = 'profiles/overlay.mjs';
  assert.equal(about(await check(module, { text: `export default () => ({});` })), 'satisfied');
  assert.equal(about(await check('profiles/hide.mjs', { text: `export default () => (${HIDE});` })), 'missing');
  const yaml = 'profiles/hide.yml';
  const text = 'adx_webpage:\n- adx_webpageid: about\n  statecode: 1\n';
  assert.equal(about(await check(yaml, { text })), 'missing');
  // Neither a disabled pages section nor a configuration without an active profile applies the file.
  const profiles = { dev: { pages: yaml } };
  assert.equal(
    about(await check(yaml, { deploymentProfiles: { default: 'dev', enabled: { pages: false }, profiles } })),
    'satisfied',
  );
  assert.equal(about(await check(yaml, { deploymentProfiles: { profiles } })), 'satisfied');
  await assert.rejects(check(yaml, { deploymentProfile: 'dev' }), /not both/);
});

test('preflight applies a legacy exported profile, and a standalone runtime needs no portal for its profile', async (t) => {
  const { check, sourceDir, root, solutionRoots } = await site(t);
  await fs.mkdir(path.join(sourceDir, 'deployment-profiles'));
  await fs.writeFile(
    path.join(sourceDir, 'deployment-profiles/dev.deployment.yml'),
    'adx_webpage:\n- adx_webpageid: about\n  statecode: 1\n',
  );
  assert.equal(about(await check('', { deploymentProfiles: undefined, deploymentProfile: 'dev' })), 'missing');
  const standalone = await preflight({
    runtime: { kind: 'dataverse-api' },
    projectRoot: root,
    solutionRoots,
    deploymentProfiles: {
      default: 'dev',
      profiles: { dev: { environmentVariables: 'profiles/dev-settings.json' } },
    },
  });
  assert.equal(standalone.summary.blocking, 0);
});

test('preflight applies the deployment profile pinned in the saved state, as the start of that state does', async (t) => {
  const { check, root, sourceDir } = await site(t);
  const stateFile = path.join(root, 'saved/state.json');
  await fs.mkdir(path.dirname(stateFile));
  await fs.writeFile(path.join(root, 'profiles/hide.mjs'), `export default () => (${HIDE});`);
  const save = (simulator) => fs.writeFile(stateFile, JSON.stringify({ version: 1, simulator }));
  const profiles = { dev: { pages: 'profiles/broken.mjs' }, test: { pages: 'profiles/hide.mjs' } };
  const pinned = (options = {}) =>
    check('profiles/broken.mjs', {
      text: `throw new Error('boom');`,
      deploymentProfiles: { default: 'dev', profiles },
      stateFile,
      ...options,
    });
  await assert.rejects(pinned(), /could not be loaded: boom/, 'a fresh state uses the default');
  await save({ deploymentProfilePin: { profile: 'test' } });
  assert.equal(about(await pinned()), 'missing');
  await assert.rejects(pinned({ simulation: { level: 'dry-run' } }), /boom/, 'a dry run restores no state');
  await save({ deploymentProfilePin: { profile: null } });
  assert.equal(about(await pinned()), 'satisfied');
  await save({ deploymentProfilePin: { profile: 'gone' } });
  await assert.rejects(pinned(), (error) => error.message.includes('"gone"') && error.message.includes(stateFile));
  // A site of a shared organization keeps its own pin beside those of the other sites.
  const own = createHash('sha256').update(sourceDir).digest('hex');
  await save({ deploymentProfilePins: { [own]: { profile: 'test' }, other: { profile: null } } });
  assert.equal(about(await pinned()), 'missing');
  await save({ deploymentProfilePins: { other: { profile: 'test' } } });
  await assert.rejects(pinned(), /boom/);
});
