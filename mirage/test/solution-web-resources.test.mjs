// @test-kind contract: a Solution web resource is found by name in any letter case, the last Solution that carries it wins, and a rich text column reads the web resource that it names
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { richTextConfigurationSource } from '../lib/richtext-config.mjs';
import { richTextImageFindings } from '../lib/richtext-images.mjs';
import { solutionWebResourceFile, webResourceName } from '../lib/solution-web-resources.mjs';
import { makeTemporaryDirectory, ownedClose, ownedFixture } from '../testing/owned-fixture.mjs';

const configuration = (height, extra = {}) => JSON.stringify({ defaultSupportedProps: { height }, ...extra });

/** A folder that holds two unpacked Solutions, as a repository with one folder per layer does. */
async function fixture(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-web-resource-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const solution = async (folder, name, files) => {
    const dir = path.join(root, folder, name);
    await fs.mkdir(path.join(dir, 'Other'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'Other/Solution.xml'),
      `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0</Version><Managed>0</Managed></SolutionManifest></ImportExportXml>`,
    );
    for (const [file, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, 'WebResources', file)), { recursive: true });
      await fs.writeFile(path.join(dir, 'WebResources', file), text);
    }
    return dir;
  };
  const base = await solution('layers', 'x_base', {
    'x_EditorConfig.js': configuration(100),
    'x_/help/notes.html': '<body>Notes</body>',
  });
  const top = await solution('layers', 'x_top', { 'x_EditorConfig.js': configuration(195) });
  return { root, layersRoot: path.join(root, 'layers'), base, top };
}

test('a web resource is found in the Solutions of a root, whatever the letter case, and the last one wins', async (t) => {
  const { layersRoot, base, top } = await fixture(t);
  const metadata = {
    roots: [layersRoot],
    layers: [
      { type: 'directory', dir: base },
      { type: 'directory', dir: top },
      { type: 'zip', dir: path.join(layersRoot, 'packed.zip') },
    ],
  };
  const text = (name, source = metadata) => {
    const file = solutionWebResourceFile(source, name);
    return file && fs.readFile(file, 'utf8');
  };
  assert.equal(await text('x_editorconfig.js'), configuration(195));
  assert.equal(await text('x_/Help/Notes.html'), '<body>Notes</body>');
  // A root that is the Solution folder itself, without layer facts.
  assert.equal(await text('x_EditorConfig.js', { roots: [base] }), configuration(100));
  for (const name of ['x_missing.js', '../Other/Solution.xml', 'x_/../x_EditorConfig.js', '', null])
    assert.equal(solutionWebResourceFile(metadata, name), null, String(name));
  assert.deepEqual(
    ['/WebResources/x_a.js', '/_webresource/x_/b.js', '$webresource:x_c.js', '/files/x_d.js', undefined].map(
      webResourceName,
    ),
    ['x_a.js', 'x_/b.js', 'x_c.js', null, null],
  );
});

test('a rich text column reads the web resource of its Solution, not a web file of the same name', async (t) => {
  const { root, top } = await fixture(t);
  const file = path.join(root, 'x_EditorConfig.js');
  await fs.writeFile(file, configuration(50, { imageEntity: { imageEntityName: 'x_pictures' } }));
  const portal = { sourceDir: root, webFiles: [{ name: 'x_EditorConfig.js', url: '/files/x_EditorConfig.js', file }] };
  const metadata = { layers: [{ type: 'directory', dir: top }] };
  const configUrl = '/WebResources/x_EditorConfig.js';
  const solution = richTextConfigurationSource(portal, metadata, configUrl);
  assert.equal(solution.url, '/_webresource/x_editorconfig.js');
  assert.equal(String(solution.read()), configuration(195));
  const webFile = richTextConfigurationSource(portal, {}, configUrl);
  assert.equal(webFile.url, '/files/x_EditorConfig.js');
  assert.equal(JSON.parse(webFile.read()).defaultSupportedProps.height, 50);
  assert.equal(richTextConfigurationSource({ webFiles: [] }, metadata, '/files/other.js'), null);
  // The finding about images follows the configuration that the editor gets.
  const site = {
    ...portal,
    forms: [{ id: 'form', name: 'Order' }],
    records: [
      {
        kind: 'basicformmetadata',
        adx_entityform: 'form',
        adx_attributelogicalname: 'x_notes',
        adx_controlstyle: 756150001,
      },
    ],
  };
  const schemas = { form: { fields: [{ name: 'x_notes', richText: { configUrl } }] } };
  assert.deepEqual(richTextImageFindings(site, schemas, metadata), []);
  assert.deepEqual(
    richTextImageFindings(site, schemas, {}).map(({ code }) => code),
    ['RICHTEXT_IMAGE_ENTITY_UNSUPPORTED'],
  );
});

test('a site serves the web resource of the last Solution at its portal address', async (t) => {
  const { root, layersRoot } = await fixture(t);
  const sourceDir = path.join(root, 'site');
  await fs.mkdir(sourceDir);
  await fs.writeFile(path.join(sourceDir, 'website.yml'), 'adx_websiteid: site\nadx_name: Fixture');
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir,
      solutionRoots: [layersRoot],
      initial: { simulator: { mode: 'local' } },
      watch: false,
    }),
  );
  const response = await fetch(new URL('/_webresource/x_editorconfig.js', app.url));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /javascript/);
  assert.equal(await response.text(), configuration(195));
  assert.equal((await fetch(new URL('/_webresource/x_missing.js', app.url))).status, 404);
});
