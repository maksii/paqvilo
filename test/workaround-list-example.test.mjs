// @test-kind contract: the workaround list of the project guide and its test work as they are written, and the test fails when a cited name is gone
import test from 'node:test';
import assert from 'node:assert/strict';
import { childTest, docBlocks, linkPackage } from './helpers/doc-example.mjs';
import { smallPortal } from './helpers/small-portal.mjs';

test('the example accepts the places that exist and names each one that is gone', async (t) => {
  const { directory, write } = smallPortal(t);
  linkPackage(directory, ['yaml']);
  const [list, example] = docBlocks('docs/project-extensions.md', 'Keep a list of workarounds');
  write('docs/workarounds.yml', list);
  write('tests/workarounds.test.mjs', example);
  const allowances = (name) => write('tests/allowances.mjs', `export const ${name} = { message: 'Sample' };\n`);
  const settings = (key) => write('mirage.project.yml', `version: 2\n${key}: 180000\n`);
  const run = () => childTest(directory, 'tests/workarounds.test.mjs');

  allowances('legacyWidgetAllowance');
  settings('startupTimeout');
  const present = await run();
  assert.equal(present.status, 0, present.output);
  assert.match(present.output, /^# pass 3$/m);

  allowances('oldWidgetAllowance');
  settings('watch');
  const gone = await run();
  assert.equal(gone.status, 1);
  assert.match(gone.output, /^# fail 2$/m);
  assert.match(gone.output, /tests\/allowances\.mjs has no export legacyWidgetAllowance/);
  assert.match(gone.output, /mirage\.project\.yml has no setting startupTimeout/);
});
