// @test-kind contract: a JSON Pages profile supplies the content of a web file the export lists without it (mirage/docs/deployment-profiles.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { importPortal } from '../lib/importer.mjs';
import { profileFixture } from './fixtures/deployment-profiles.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';

const captured = 'var Captured = 1;\r\nwindow.captured = true;\r\n';

async function suppliedFixture(t, patch) {
  const fixture = await profileFixture(t);
  const write = async (name, content) => {
    const file = path.join(fixture.root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  };
  // The export lists the web file record but holds no bytes for it.
  await write(
    'portal/web-files/Core.js.webfile.yml',
    'adx_webfileid: core\nadx_name: Core.js\nadx_partialurl: Core.js\nadx_parentpageid: home\nmimetype: application/javascript',
  );
  await write('profiles/web-files/Core.js', captured);
  await write('outside.js', 'var outside = 1;');
  await write('profiles/test.json', JSON.stringify({ adx_webfile: [{ adx_webfileid: 'core', ...patch }] }));
  return fixture;
}

test('a JSON profile serves a captured web file the export lists without content, its bytes unchanged', async (t) => {
  const fixture = await suppliedFixture(t, { filecontent: 'web-files/Core.js' });
  const exported = await importPortal(fixture.sourceDir);
  assert.equal(
    exported.webFiles.some((file) => file.id === 'core'),
    false,
    'the export alone has no bytes for it',
  );
  const app = ownedClose(
    t,
    await createSimulator({
      ...fixture.options,
      deploymentProfiles: { ...fixture.deploymentProfiles, default: 'test' },
      watch: false,
    }),
  );
  const response = await fetch(`${app.url}/Core.js`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /javascript/);
  // The whole response: the captured bytes, then only the provenance trailer local scripts get (a source map whose
  // content is the captured file, and its sourceURL).
  const body = Buffer.from(await response.arrayBuffer()).toString('utf8');
  const trailer =
    /\n\/\/# sourceMappingURL=data:application\/json;charset=utf-8;base64,([A-Za-z0-9+/=]+)\n\n\/\/# sourceURL=file:\/\/[^\n]*\/profiles\/web-files\/Core\.js\n$/;
  const match = trailer.exec(body);
  assert.ok(match, body);
  assert.equal(body.slice(0, match.index), captured);
  assert.deepEqual(JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')).sourcesContent, [captured]);
  const resource = app.portal.webFiles.find((file) => file.id === 'core');
  assert.equal(resource.root, await fs.realpath(path.join(fixture.root, 'profiles')));
  assert.equal(Object.hasOwn(resource.metadata, 'filecontent'), false);
});

test('a supplied web file must be a file below the JSON profile folder', async (t) => {
  for (const [filecontent, message] of [
    ['../outside.js', /not a file below the profile's folder/],
    ['web-files/Absent.js', /not a file below the profile's folder/],
    ['', /needs a JSON profile and a file path/],
  ]) {
    const fixture = await suppliedFixture(t, { filecontent });
    await assert.rejects(
      importPortal(fixture.sourceDir, {
        deploymentProfile: 'test',
        deploymentProfileFile: path.join(fixture.root, 'profiles/test.json'),
      }),
      message,
    );
  }
});

test('ordered Pages files keep sibling fields, add web files, and expose the effective field sources', async (t) => {
  const fixture = await suppliedFixture(t, { adx_partialurl: 'Bundle.js' });
  const dir = path.join(fixture.root, 'profiles');
  await fs.writeFile(
    path.join(fixture.sourceDir, 'settings.sitesetting.yml'),
    'adx_sitesettingid: theme\nadx_name: Theme\nadx_value: old',
  );
  await fs.writeFile(
    path.join(dir, 'base.deployment.yml'),
    `
adx_sitesetting:
- adx_sitesettingid: theme
  adx_value: first
adx_contentsnippet:
- adx_contentsnippetid: greeting
  adx_name: Title
  adx_value: base
adx_webtemplate:
- adx_webtemplateid: main
  adx_source: '<b>{{ snippets.Title }}</b>'
adx_webfile:
- adx_webfileid: core
  filecontent: web-files/Core.js
`,
  );
  await fs.mkdir(path.join(dir, 'local'));
  await fs.writeFile(path.join(dir, 'local', 'other.txt'), 'secondary');
  await fs.writeFile(
    path.join(dir, 'local', 'a.yml'),
    `
adx_sitesetting:
- adx_sitesettingid: theme
  adx_value: second
adx_contentsnippet:
- adx_contentsnippetid: greeting
  adx_value: middle
adx_webfile:
- adx_webfileid: extra
  adx_name: other.txt
  adx_parentpageid: home
  adx_partialurl: other.txt
  filecontent: other.txt
`,
  );
  await fs.writeFile(
    path.join(dir, 'test.json'),
    JSON.stringify({
      adx_webfile: [{ adx_webfileid: 'core', adx_partialurl: 'Bundle.js' }],
      adx_contentsnippet: [{ adx_contentsnippetid: 'greeting', adx_value: 'last' }],
    }),
  );
  const pages = ['base.deployment.yml', 'local/a.yml', 'test.json'].map((file) => path.join(dir, file));
  const app = ownedClose(
    t,
    await createSimulator({
      ...fixture.options,
      watch: false,
      port: 0,
      deploymentProfiles: { default: 'dev', profiles: { dev: { pages } } },
    }),
  );
  assert.equal(app.portal.settings.Theme, 'second');
  assert.equal(app.portal.snippets.Title, 'last');
  assert.match(await (await fetch(app.url)).text(), /<b>last<\/b>/);
  assert.ok((await (await fetch(`${app.url}/Bundle.js`)).text()).startsWith(captured));
  assert.equal(await (await fetch(`${app.url}/other.txt`)).text(), 'secondary');
  const env = await (await fetch(`${app.url}/_sim/api/environment`)).json();
  assert.deepEqual(env.profileSelection.sources.pages, pages);
  assert.deepEqual(
    env.pageChanges.filter((item) => item.recordId === 'greeting').map(({ fields, file }) => [fields, file]),
    [
      [['adx_name'], pages[0]],
      [['adx_value'], pages[2]],
    ],
  );
  assert.doesNotMatch(JSON.stringify(env.pageChanges), /secondary|middle|last/);
});

test('YAML web file paths stay inside the supplying profile folder', async (t) => {
  const fixture = await suppliedFixture(t, {});
  const file = path.join(fixture.root, 'profiles/dev.yml');
  await fs.writeFile(file, 'adx_webfile:\n- adx_webfileid: core\n  filecontent: ../outside.js');
  await assert.rejects(
    importPortal(fixture.sourceDir, { deploymentProfile: 'dev', deploymentProfileFile: file }),
    /not a file below the profile's folder/,
  );
});

test('Pages table names match form metadata and short keys select the record by ID', async (t) => {
  const fixture = await profileFixture(t);
  const patches = {};
  for (const [table, kind] of [
    ['entityformmetadata', 'basicformmetadata'],
    ['webformmetadata', 'advancedformmetadata'],
    ['webformstep', 'advancedformstep'],
  ]) {
    const key = 'adx_' + table + 'id';
    await fs.writeFile(
      path.join(fixture.sourceDir, 'Rows.' + kind + '.yml'),
      JSON.stringify([
        { [key]: 'first', adx_name: 'Shared' },
        { [key]: 'second', adx_name: 'Shared' },
      ]),
    );
    patches['adx_' + table] = [{ [key]: 'second', adx_description: 'Sample' }];
  }
  const file = path.join(fixture.root, 'profiles/metadata.json');
  const overlay = path.join(fixture.root, 'profiles/short.yml');
  await fs.writeFile(file, JSON.stringify(patches));
  await fs.writeFile(overlay, 'advancedformstep:\n- id: second\n  name: Shared\n  description: Updated');
  const portal = await importPortal(fixture.sourceDir, {
    deploymentProfile: 'metadata',
    deploymentProfileFile: [file, overlay],
  });
  assert.deepEqual(
    portal.profileChanges.map(({ kind, recordId, file }) => [kind, recordId, file]),
    [
      ['basicformmetadata', 'second', file],
      ['advancedformmetadata', 'second', file],
      ['advancedformstep', 'second', overlay],
    ],
  );
});
