// @test-kind contract: Paqvilo's own seeding of Solution workflows: which rows a start or a source reload writes, and how often it checks the metadata
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readStateFile } from '../lib/state-storage.mjs';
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

test('a changed workflow adds its own rows to the state file, not the table', async (t) => {
  const app = await generatedProject(t, { workflows: 60 }),
    runtime = await app.startPortal(),
    size = async () => (await fs.stat(app.stateFile)).size,
    before = await size();
  await renameWorkflows(app.solutionRoot, (name) => name.startsWith('Invented7.'));
  await runtime.reload();
  const written = (await size()) - before;
  assert.ok(written > 0 && written < 10000, `${written} bytes`);
  const changed = (await readStateFile(app.stateFile)).tables.workflow.filter((row) => row.name.startsWith('Renamed'));
  assert.equal(changed.length, 2);
  await settled(runtime);
});

test('a workflow that several layers hold is one row with the definition of the last layer', async (t) => {
  const app = await generatedProject(t, { workflows: 3 }),
    later = path.join(path.dirname(app.solutionRoot), 'solution-later');
  await fs.cp(app.solutionRoot, later, { recursive: true });
  const manifest = path.join(later, 'Other', 'Solution.xml');
  await fs.writeFile(manifest, (await fs.readFile(manifest, 'utf8')).replace('ContosoGenerated', 'ContosoLater'));
  await renameWorkflows(later, (name) => name.startsWith('Invented1.'));
  app.solutionRoots.push(later);
  const runtime = await app.startPortal();
  const names = () => runtime.store.state.tables.workflow.map((row) => `${row.type} ${row.name}`);
  assert.deepEqual(names(), [
    '1 Invented workflow 0',
    '2 Invented workflow 0',
    '1 Renamed workflow 1',
    '2 Renamed workflow 1',
    '1 Invented workflow 2',
    '2 Invented workflow 2',
  ]);
  await settled(runtime);
});

// The metadata checks `work` makes: every check compares the name of the first form with the one of the last check.
async function metadataChecks(runtime, work) {
  const [{ name }] = runtime.store.state.tables.systemform,
    { is } = Object;
  let compared = 0;
  Object.is = (left, right) => {
    if (left === name) compared++;
    return is(left, right);
  };
  try {
    await work();
  } finally {
    Object.is = is;
  }
  return compared;
}

test('the metadata checks of a seed do not depend on the number of workflow rows', async (t) => {
  const reloads = [],
    resets = [];
  for (const workflows of [4, 24]) {
    const app = await generatedProject(t, { workflows, forms: 8, views: 8 }),
      runtime = await app.startPortal(),
      writes = countWorkflowWrites(t);
    await renameWorkflows(app.solutionRoot, () => true);
    reloads.push(await metadataChecks(runtime, () => runtime.reload()));
    assert.equal(writes(), workflows * 4, 'every definition and activation is replaced');
    // A reset seeds every row inside a request, whose own reading of the metadata ends with the first write.
    resets.push(
      await metadataChecks(runtime, async () => {
        const headers = { 'x-sim-csrf': runtime.csrf };
        const answer = await fetch(`${runtime.url}/_sim/api/reset`, { method: 'POST', headers });
        assert.equal(answer.status, 200);
      }),
    );
    assert.equal(runtime.store.state.tables.workflow.length, workflows * 2);
    t.mock.restoreAll();
    await settled(runtime);
  }
  assert.ok(reloads[0] > 0 && resets[0] > 0);
  assert.equal(reloads[1], reloads[0]);
  assert.equal(resets[1], resets[0]);
});

test('a changed column of a workflow stays at a reload until the source changes it, and a reset takes it back', async (t) => {
  const app = await generatedProject(t, { workflows: 2 }),
    runtime = await app.startPortal(),
    definition = () => runtime.store.state.tables.workflow.find((row) => row.type === 1),
    { workflowid, name } = definition();
  const change = (data) => runtime.store.update('workflow', workflowid, data, { admin: true });
  await change({ name: 'Own name' });
  await runtime.reload();
  assert.equal(definition().name, 'Own name');
  await renameWorkflows(app.solutionRoot, () => true);
  await runtime.reload();
  assert.equal(definition().name, name.replace('Invented', 'Renamed'));
  await change({ name: 'Own name' });
  const headers = { 'x-sim-csrf': runtime.csrf };
  assert.equal((await fetch(`${runtime.url}/_sim/api/reset`, { method: 'POST', headers })).status, 200);
  assert.equal(definition().name, name.replace('Invented', 'Renamed'));
  await settled(runtime);
});
