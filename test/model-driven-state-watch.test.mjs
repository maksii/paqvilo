// @test-kind contract: a model-driven session does not reload for what a Mirage runtime of the same project writes among the sources
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { modelDrivenWatchFilter } from '../lense/commands/model-driven.mjs';

const root = path.join(path.parse(process.cwd()).root, 'invented', 'solution');
const file = { isFile: () => true };
const project = (settings) => ({
  configFile: path.join(root, 'mirage.project.yml'),
  runtime: { kind: 'model-driven' },
  stateNamespace: 'contoso',
  portals: [],
  solutionRoots: [root],
  ...settings,
});

test('a state file, its companions and the companion logs in a Solution folder are left out, sources are not', () => {
  const layers = [{ type: 'directory', dir: root }];
  const folder = path.join(root, 'Workflows');
  const ignored = modelDrivenWatchFilter(
    project({ stateFile: path.join(folder, 'state.json'), companionServices: [{ logFile: 'worker.log' }] }),
    layers,
  );
  for (const name of ['state.json', 'state.json.lock', 'state.json.records/page.json', 'worker.log'])
    assert.equal(ignored(path.join(folder, name), file), true, name);
  assert.equal(ignored(path.join(folder, 'Flow.json'), file), false);
  const kept = modelDrivenWatchFilter(project({ stateDirectory: folder }), layers);
  assert.equal(kept(path.join(folder, 'organization', 'state.json'), file), true);
  assert.equal(kept(path.join(folder, 'state.json'), file), false, 'another file of the same name is a source');
});
