// @test-kind contract: only packs active on the same portal must have distinct scene IDs.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createMirageContext, preflight, readStateFile } from '../api.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';

const scenePack = (id) => `export default {
  id: '${id}', name: '${id}', description: 'Invented pack',
  matches: ({ portal }) => portal.website.id === '${id}',
  scenes: { walk: { run() {} } }
};`;

async function project(t) {
  const { root } = await sourceFixture(t, {
    prefix: 'scene-project-',
    files: {
      'one/website.yml': 'adx_name: One\nadx_websiteid: one',
      'two/website.yml': 'adx_name: Two\nadx_websiteid: two',
      'one.mjs': scenePack('one'),
      'two.mjs': scenePack('two'),
      'solution/Other/Solution.xml':
        '<ImportExportXml><SolutionManifest><UniqueName>Invented</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
      'data.mjs': `export default {
        id: 'data', name: 'Data', description: 'Invented', matches: () => true, presets: () => ({}),
        dataset: ({ portal }) => ({ tables: { contact: [{ contactid: 'example', firstname: portal.website.id }] } })
      };`,
      'project.yml':
        'version: 1\nportals: [{id: one, path: one}, {id: two, path: two}]\ndataPacks: [one.mjs, two.mjs, data.mjs]',
      'paqvilo.config.yml': 'sites:\n  sample:\n    source: one\n    mirage: { project: ./project.yml }',
    },
  });
  return root;
}

test('offline generation can select a project portal when scenes in another portal have the same ID', async (t) => {
  const root = await project(t);
  let error = '';
  const code = await runMirageCommand(
    ['data', 'generate', '--project', 'project.yml', '--portal', 'two', '--pack', 'data', '--state', 'state.json'],
    { cwd: root, stdout: { write() {} }, stderr: { write: (text) => (error += text) } },
  );
  assert.equal(code, 0, error);
  assert.equal((await readStateFile(path.join(root, 'state.json'))).tables.contact[0].firstname, 'two');
});

test('a catalogue context binds all packs and the CLI lists only the scene of the running portal', async (t) => {
  const root = await project(t);
  const context = await createMirageContext({ config: path.join(root, 'paqvilo.config.yml') });
  assert.equal(context.packs.length, 3);
  const sim = ownedClose(
    t,
    await context.createSimulator({ sourceDir: path.join(root, 'one'), watch: false, port: 0 }),
  );
  const cli = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [cli, 'mirage', 'scene', 'list', '--origin', sim.url, '--json'],
    { windowsHide: true },
  );
  assert.deepEqual(JSON.parse(stdout).scenes, [
    { id: 'walk', packId: 'one', name: 'walk', description: '', run: null },
  ]);
});

test('standalone preflight still detects collisions because all registered packs are active', async (t) => {
  const root = await project(t);
  const packs = ['one.mjs', 'two.mjs'].map((file) => path.join(root, file));
  await assert.rejects(
    preflight({ runtime: { kind: 'dataverse-api' }, solutionRoots: [path.join(root, 'solution')], packs }),
    /Ambiguous scenes registration for walk in packs one and two/,
  );
});
