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
      ...fixture,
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
