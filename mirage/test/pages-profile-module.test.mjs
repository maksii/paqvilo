// @test-kind contract: Paqvilo's own pages profile modules and supplied web files, documented in mirage/docs/deployment-profiles.md
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { importPortal } from '../lib/importer.mjs';
import {
  deploymentProfilesStatus,
  loadDeploymentProfiles,
  resolveDeploymentProfiles,
} from '../lib/deployment-profiles.mjs';
import { profileFixture } from './fixtures/deployment-profiles.mjs';

// Reads the greeting template through the portal, so its result follows a source edit.
const OVERLAY = `export default ({ portal, profile }) => {
  const heading = /<h1/.test(Object.values(portal.templates)[0].source) ? 'heading' : 'no heading';
  return { adx_contentsnippet: [{ adx_contentsnippetid: 'greeting', adx_value: \`Computed for \${profile}: \${heading}\` }] };
};
`;

async function moduleSite(t, text = OVERLAY) {
  const fixture = await profileFixture(t);
  const file = path.join(fixture.root, 'profiles/overlay.mjs');
  await fs.writeFile(file, text);
  const deploymentProfiles = { default: 'dev', profiles: { dev: { pages: 'profiles/overlay.mjs' } } };
  const start = () =>
    createSimulator({
      sourceDir: fixture.sourceDir,
      projectRoot: fixture.root,
      deploymentProfiles,
      stateFile: path.join(fixture.root, 'state.json'),
      port: 0,
      watch: false,
    });
  return { ...fixture, file, start, deploymentProfiles };
}

const body = async (app, url = '/') => (await fetch(app.url + url)).text();
const status = async (app) => (await fetch(app.url + '/_sim/api/status')).json();

test('a pages module computes the patches from the imported portal and runs again when a source file changes', async (t) => {
  const site = await moduleSite(t);
  const app = await site.start();
  site.onCleanup(() => app.close());
  assert.match(await body(app), /Computed for dev: heading/);
  const before = await status(app);
  const template = path.join(site.sourceDir, 'web-templates/Main.webtemplate.source.html');
  await fs.writeFile(template, '<html><body><h2>{{ snippets.Greeting }}</h2></body></html>');
  await app.reload();
  assert.match(await body(app), /<h2>Computed for dev: no heading<\/h2>/);
  assert.notEqual((await status(app)).sourceFingerprint, before.sourceFingerprint);
});

test('an edited pages module is loaded again', async (t) => {
  const site = await moduleSite(t);
  const app = await site.start();
  site.onCleanup(() => app.close());
  await fs.writeFile(site.file, OVERLAY.replace('Computed', 'Recomputed'));
  await app.reload();
  assert.match(await body(app), /Recomputed for dev/);
});

test('a pages module that throws keeps the last portal and reports the error', async (t) => {
  const site = await moduleSite(t);
  const app = await site.start();
  site.onCleanup(() => app.close());
  await fs.writeFile(site.file, "export default () => { throw new Error('no such template'); };");
  await assert.rejects(app.reload(), /Deployment profile 'dev' pages module overlay\.mjs failed: no such template/);
  assert.match(await body(app), /Computed for dev: heading/);
  const { diagnostics } = await (await fetch(app.url + '/_sim/api/diagnostics')).json();
  assert.ok(diagnostics.some((item) => item.code === 'RELOAD_FAILED' && /no such template/.test(item.message)));
  await fs.writeFile(site.file, OVERLAY);
  await app.reload();
  assert.match(await body(app), /Computed for dev: heading/);
});

test('a pages module sees the profile files listed before it, and runs once per import', async (t) => {
  const site = await moduleSite(
    t,
    `globalThis.overlayRuns ??= 0;
export default ({ portal }) => {
  globalThis.overlayRuns += 1;
  const text = JSON.stringify(portal.records);
  return { adx_contentsnippet: [{ adx_contentsnippetid: 'greeting', adx_value: text.includes('Development') ? 'after dev.yml' : 'too early' }] };
};`,
  );
  t.after(() => delete globalThis.overlayRuns);
  const files = [path.join(site.root, 'profiles/dev.yml'), site.file];
  const portal = await importPortal(site.sourceDir, { deploymentProfile: 'dev', deploymentProfileFile: files });
  assert.equal(globalThis.overlayRuns, 1);
  assert.match(JSON.stringify(portal.records), /after dev\.yml/);
});

test('a pages module is refused outside the pages section, without a function and with an invalid result', async (t) => {
  const site = await moduleSite(t, 'export default 1;');
  assert.throws(
    () => resolveDeploymentProfiles({ profiles: { dev: { environmentVariables: 'a.mjs' } } }, site.root),
    /environmentVariables requires a JSON or YAML file path/,
  );
  const config = resolveDeploymentProfiles(site.deploymentProfiles, site.root);
  const loaded = await loadDeploymentProfiles(config);
  const importWith = () =>
    importPortal(site.sourceDir, { deploymentProfile: 'dev', deploymentProfileFile: loaded.pagesFile });
  await assert.rejects(importWith(), /must default-export a function/);
  assert.match(JSON.stringify(await deploymentProfilesStatus(config)), /must default-export a function/);
  for (const result of ['null', '[]', '{ adx_contentsnippet: 1 }']) {
    await fs.writeFile(site.file, `export default () => (${result});`);
    await assert.rejects(importWith(), /pages module overlay\.mjs failed/, result);
  }
});

test('an edited filecontent file raises the revision and changes the source fingerprint', async (t) => {
  const fixture = await profileFixture(t);
  await fs.mkdir(path.join(fixture.sourceDir, 'web-files'), { recursive: true });
  await fs.writeFile(
    path.join(fixture.sourceDir, 'web-files/app.js.webfile.yml'),
    'adx_webfileid: app\nadx_name: app.js\nadx_partialurl: app.js\nadx_parentpageid: home\nfilename: app.js',
  );
  await fs.writeFile(path.join(fixture.sourceDir, 'web-files/app.js'), 'window.v="source";');
  await fs.writeFile(
    path.join(fixture.root, 'profiles/files.json'),
    JSON.stringify({ adx_webfile: [{ adx_webfileid: 'app', filecontent: 'app.local.js' }] }),
  );
  const local = path.join(fixture.root, 'profiles/app.local.js');
  await fs.writeFile(local, 'window.v="one";');
  const app = await createSimulator({
    sourceDir: fixture.sourceDir,
    projectRoot: fixture.root,
    deploymentProfiles: { default: 'dev', profiles: { dev: { pages: 'profiles/files.json' } } },
    stateFile: path.join(fixture.root, 'state.json'),
    port: 0,
    watch: true,
  });
  fixture.onCleanup(() => app.close());
  const before = await status(app);
  const events = await fetch(app.url + '/__sim/events');
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  fixture.onCleanup(() => reader.cancel().catch(() => {}));
  await reader.read();
  await fs.writeFile(local, 'window.v="two";');
  let after = await status(app);
  while (after.revision === before.revision || after.sourceFingerprint === before.sourceFingerprint) {
    await reader.read();
    after = await status(app);
  }
  assert.ok(after.revision > before.revision);
  assert.match(await body(app, '/app.js'), /^window\.v="two";/);
});
