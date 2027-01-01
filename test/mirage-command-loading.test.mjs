// @test-kind contract: the mirage command refuses a missing --project file and a --solution-order beside --project before it loads providers or the renderer, inspects a runtime without the renderer, and reads the project file once for data generate
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { trackModules } from '../mirage/test/module-loading.mjs';
import { smallPortal } from './helpers/small-portal.mjs';

test('Mirage checks input paths before loading providers and loads the renderer only for portals', async (t) => {
  const loaded = trackModules(t);
  const { runMirageCommand } = await import('../mirage/cli-command.mjs');
  const { directory: cwd } = smallPortal(t);
  let output = '';
  const stream = { write: (text) => (output += text) };
  const inspect = (...args) =>
    runMirageCommand(['inspect', ...args, '--json'], { cwd, stdout: stream, stderr: stream });
  assert.equal(await inspect('--project', 'missing.yml'), 1);
  assert.match(JSON.parse(output).error.message, /--project file not found/);
  for (const name of ['liquid', 'provider-modules', 'project-settings', 'solution-runtime-source'])
    assert.equal(loaded(name), false, name);
  output = '';
  assert.equal(await inspect('--project', 'missing.yml', '--solution-order', 'explicit'), 1);
  assert.match(JSON.parse(output).error.message, /--solution-order is supplied by the project/);
  output = '';
  assert.equal(await inspect('--runtime', 'dataverse-api'), 0, output);
  assert.equal(JSON.parse(output).runtime.kind, 'dataverse-api');
  assert.ok(loaded('provider-modules'));
  assert.ok(loaded('solution-runtime-source'));
  assert.equal(loaded('liquid'), false);
});

test('data generate selects the portal and its packs from one project read', async (t) => {
  const { runMirageCommand } = await import('../mirage/cli-command.mjs');
  const { directory: cwd, write, file } = smallPortal(t);
  const project = write('project.yml', {
    version: 2,
    portals: [{ id: 'main', path: './portal' }],
    dataPacks: ['./sample.mjs'],
  });
  write(
    'sample.mjs',
    `export default {
    id: 'sample', name: 'Example', description: 'Example', matches: () => true, presets: () => ({}),
    dataset: ({ portal }) => ({ tables: { x_item: [{ x_itemid: portal.website.id }] } }),
  };`,
  );
  const read = t.mock.method(fs, 'readFile');
  let output = '';
  const stream = { write: (text) => (output += text) };
  const code = await runMirageCommand(
    ['data', 'generate', '--project', project, '--pack', 'sample', '--state', 'state.json', '--json'],
    { cwd, stdout: stream, stderr: stream },
  );
  assert.equal(code, 0, output);
  assert.equal(read.mock.calls.filter(({ arguments: [name] }) => name === project).length, 1);
  const { readStateFile } = await import('../mirage/lib/state-storage.mjs');
  assert.equal(
    (await readStateFile(file('state.json'))).tables.x_item[0].x_itemid,
    '11111111-1111-4111-8111-111111111111',
  );
});
