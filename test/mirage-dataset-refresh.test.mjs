// @test-kind contract: the launcher shows what a kept state has not taken over from a changed pack, and forwards a requested refresh (mirage/docs/data-packs.md)
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { workspace } from './mirage-stop-workspace.mjs';
import { readStateFile } from '../mirage/lib/state-storage.mjs';

const pack = (version, title) => `export default {
  id: 'contoso', name: 'Contoso', description: 'Invented', matches: () => true,
  presets: () => ({ base: { name: 'Base', description: 'Rules',
    mappings: { widget: { idColumn: 'widgetid', entitySet: 'widgets' } }, tables: { widget: [] },
    plugins: [{ id: 'title', entity: 'widget', operations: ['create'], set: { name: '${title}' } }] } }),
  datasets: { items: () => ({ provenance: { version: ${version} }, tables: { widget: [{ widgetid: 'v${version}' }] } }) },
};`;

test('start and status warn about a changed dataset until start refreshes it, and a running runtime refuses', async (t) => {
  const { directory, defaults, start, run } = await workspace(t);
  const config = path.join(directory, 'team.json');
  const target = ['--config', config, '--site', 'portal', '--profile', 'team'];
  await fs.writeFile(
    config,
    JSON.stringify({
      sourceRoot: defaults,
      sites: {
        portal: {
          source: 'portal',
          environments: { dev: 'https://test.invalid' },
          mirage: {
            port: 0,
            dataPacks: ['./pack.mjs'],
            profiles: { team: { preset: 'base', datasets: [{ id: 'items', pack: 'contoso' }] } },
          },
        },
      },
    }),
  );
  const stop = async () => {
    const stopped = await run(['mirage', 'stop', '--config', config, '--site', 'portal', '--json']);
    assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  };
  const module = path.join(directory, 'pack.mjs');
  await fs.writeFile(module, pack(1, 'one'));
  assert.equal((await start(target)).runtime.startupPreset.drift, undefined);
  await stop();

  await fs.writeFile(module, pack(2, 'two'));
  const warning = /Warning: Dataset 'items' .*stored version 1, current version 2.*--refresh-dataset items/;
  const kept = await run(['mirage', 'start', ...target]);
  assert.equal(kept.status, 0, kept.stdout + kept.stderr);
  assert.match(kept.stdout, warning);
  const status = await run(['mirage', 'status', '--config', config, '--site', 'portal']);
  assert.match(status.stdout, warning);
  for (const option of [['--refresh-dataset', 'items'], ['--refresh-rules']]) {
    const running = await run(['mirage', 'start', ...target, ...option]);
    assert.notEqual(running.status, 0);
    assert.match(running.stdout + running.stderr, /already runs at .*Stop it with paqvilo mirage stop/);
  }
  await stop();

  const refreshed = await start([...target, '--refresh-dataset', 'items', '--refresh-rules']);
  assert.equal(refreshed.runtime.startupPreset.drift, undefined);
  assert.deepEqual(refreshed.runtime.startupPreset.refreshedDatasets, ['items']);
  const settled = await run(['mirage', 'status', '--config', config, '--site', 'portal']);
  assert.doesNotMatch(settled.stdout, /Warning: Dataset/);
  await stop();
  const state = await readStateFile(refreshed.stateFile);
  assert.equal(state.plugins[0].set.name, 'two');
  assert.deepEqual(state.provenance.datasetSlices, ['items']);
});

test('a preset without a startup profile also gets the dataset files of hostedData, and a refresh of them', async (t) => {
  const { directory, defaults, start, run } = await workspace(t);
  const config = path.join(directory, 'team.json');
  const target = ['--config', config, '--site', 'portal'];
  const file = path.join(directory, 'labels.json');
  const labels = (name) =>
    fs.writeFile(
      file,
      JSON.stringify({
        mappings: { x_label: { idColumn: 'x_labelid', entitySet: 'x_labels' } },
        tables: { x_label: [{ x_labelid: '00000000-0000-4000-8000-000000000001', x_name: name }] },
      }),
    );
  const mirage = {
    port: 0,
    dataPacks: ['./pack.mjs'],
    preset: 'base',
    presetMode: 'bootstrap',
    hostedData: { labels: { file: './labels.json', tables: { x_label: { columns: ['x_name'] } } } },
  };
  const portal = { source: 'portal', environments: { dev: 'https://test.invalid' }, mirage };
  await fs.writeFile(config, JSON.stringify({ sourceRoot: defaults, sites: { portal } }));
  await fs.writeFile(path.join(directory, 'pack.mjs'), pack(1, 'one'));
  const stop = async () => {
    const stopped = await run(['mirage', 'stop', ...target, '--json']);
    assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  };
  const stored = async ({ stateFile }) => {
    const { plugins, tables } = await readStateFile(stateFile);
    return [plugins[0].set.name, tables.x_label.map(({ x_name: name }) => name)];
  };
  await labels('First');
  const first = await start(target);
  await stop();
  assert.deepEqual(await stored(first), ['one', ['First']]);

  await labels('Second');
  const kept = await run(['mirage', 'start', ...target]);
  assert.equal(kept.status, 0, kept.stdout + kept.stderr);
  assert.match(kept.stdout, /Warning: Dataset 'labels' .*--refresh-dataset labels/);
  await stop();
  assert.deepEqual(await stored(first), ['one', ['First']]);
  const refreshed = await start([...target, '--refresh-dataset', 'labels']);
  await stop();
  assert.deepEqual(await stored(refreshed), ['one', ['Second']]);
});
