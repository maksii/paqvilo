// @test-kind contract: Paqvilo's own seeding of Solution workflows: which rows a start or a source reload writes, and how often it checks the metadata
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { countWorkflowWrites, generatedProject, settled } from './support/generated-project.mjs';

test('a restart without source changes writes no workflow row', async (t) => {
  const app = await generatedProject(t, { workflows: 6 }),
    writes = countWorkflowWrites(t);
  await settled(await app.startPortal());
  assert.equal(writes(), 12, 'six definitions and their activations');
  const runtime = await app.startPortal();
  assert.equal(runtime.store.state.tables.workflow.length, 12);
  await settled(runtime);
  assert.equal(writes(), 0);
});

async function renameWorkflows(folder, choose) {
  const names = await fs.readdir(path.join(folder, 'Workflows'));
  for (const name of names.filter(choose)) {
    const file = path.join(folder, 'Workflows', name);
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('Invented workflow', 'Renamed workflow'));
  }
}

test('a source reload replaces the rows of the changed workflow only', async (t) => {
  const app = await generatedProject(t, { workflows: 6 }),
    runtime = await app.startPortal(),
    writes = countWorkflowWrites(t);
  const kept = runtime.store.state.tables.workflow.map((row) => row.name).filter((name) => !name.endsWith(' 3'));
  await renameWorkflows(app.solutionRoot, (name) => name.startsWith('Invented3.'));
  await runtime.reload();
  assert.equal(writes(), 4, 'one definition and its activation, removed and inserted');
  const names = runtime.store.state.tables.workflow.map((row) => row.name);
  assert.deepEqual(names, [...kept, 'Renamed workflow 3', 'Renamed workflow 3']);
  await fs.rm(path.join(app.solutionRoot, 'Workflows', 'Invented4.xaml.data.xml'));
  await runtime.reload();
  assert.equal(runtime.store.state.tables.workflow.filter((row) => row.name.endsWith(' 4')).length, 0);
  await settled(runtime);
});

test('the metadata checks of a seed do not depend on the number of workflow rows', async (t) => {
  const checks = [];
  for (const workflows of [4, 24]) {
    const app = await generatedProject(t, { workflows, forms: 8, views: 8 }),
      runtime = await app.startPortal(),
      writes = countWorkflowWrites(t);
    // Every check compares the name of the first form with the one of the last check.
    const [{ name }] = runtime.store.state.tables.systemform,
      { is } = Object;
    let compared = 0;
    await renameWorkflows(app.solutionRoot, () => true);
    Object.is = (left, right) => {
      if (left === name) compared++;
      return is(left, right);
    };
    try {
      await runtime.reload();
    } finally {
      Object.is = is;
    }
    assert.equal(writes(), workflows * 4, 'every definition and activation is replaced');
    t.mock.restoreAll();
    assert.ok(compared > 0);
    checks.push(compared);
    await settled(runtime);
  }
  assert.equal(checks[1], checks[0]);
});
