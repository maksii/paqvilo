// @test-kind contract: Mirage's own persona runtime manager and its settings: launches, fingerprints, owned snapshot folders and configuration checks; no native behaviour is claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createPersonaContexts } from '../lib/persona-contexts.mjs';
import { abandonedSnapshot } from '../lib/abandoned-snapshot.mjs';
import { personaContextSettings } from '../lib/persona-context-settings.mjs';
import { claimStateFile } from '../lib/state-file-claim.mjs';
import { loadConfig } from '../../lense/config.mjs';
import os from 'node:os';
import path from 'node:path';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

test('context launches serialize duplicate starts, fingerprint definitions and clean failed snapshots', async (t) => {
  // The manager's folder is the test's own: its default is under the working directory, which is the checkout here.
  const owned = await makeTemporaryDirectory(path.join(os.tmpdir(), 'persona-runtimes-'));
  t.after(() => fs.rm(owned, { recursive: true, force: true }));
  let starts = 0;
  const directories = [],
    closed = [];
  const manager = createPersonaContexts({
    directory: owned,
    maxInstances: 2,
    snapshot: async (file) => {
      directories.push(path.dirname(file));
      await fs.writeFile(file, 'fixture');
    },
    start: async ({ definition }) => {
      if (definition.id === 'broken') throw Error('Synthetic start failure');
      starts++;
      return { url: 'http://127.0.0.1:' + starts, close: async () => closed.push(starts) };
    },
  });
  try {
    await assert.rejects(manager.open({ id: 'broken', label: 'Broken' }), /Synthetic start failure/);
    assert.equal(manager.list().items.length, 0);
    await assert.rejects(fs.stat(directories[0]));
    const [first, second] = await Promise.all([
      manager.open({ id: 'one', label: 'One' }),
      manager.open({ id: 'one', label: 'One' }),
    ]);
    assert.equal(starts, 1);
    assert.equal(first.id, second.id);
    assert.equal(second.created, false);
    assert.ok(directories.every((directory) => directory.startsWith(owned + path.sep)));
    const scenario = await manager.open({ id: 'one', label: 'One' }, { scenario: 'another-start-page' });
    assert.equal(scenario.id, first.id);
    assert.equal(starts, 1);
    const updated = await manager.open({ id: 'one', label: 'Updated' });
    assert.notEqual(updated.id, first.id);
    await assert.rejects(manager.open({ id: 'three', label: 'Three' }), (e) => e.code === 'PersonaContextLimit');
    await manager.stop(first.id);
    assert.equal(manager.list().items.length, 1);
    await assert.rejects(manager.open({ id: 'one', label: 'One' }, { instanceKey: '../escape' }), /instanceKey/);
  } finally {
    await manager.close();
  }
  for (const directory of directories) await assert.rejects(fs.stat(directory));
  assert.equal(closed.length, 2);
  await assert.rejects(manager.open({ id: 'one', label: 'One' }), /closed/);
});

test('the first launch removes the snapshot folders a killed parent left, and keeps one a running runtime uses', async (t) => {
  const owned = await makeTemporaryDirectory(path.join(os.tmpdir(), 'persona-runtimes-'));
  t.after(() => fs.rm(owned, { recursive: true, force: true }));
  // Three folders from earlier parents: two abandoned, one whose runtime still runs; and a folder that is not a snapshot.
  for (const name of ['instance-dead1', 'instance-dead2', 'instance-live', 'notes']) {
    await fs.mkdir(path.join(owned, name));
    await fs.writeFile(path.join(owned, name, 'state.json'), 'fixture');
  }
  const judged = [];
  const manager = createPersonaContexts({
    directory: owned,
    maxInstances: 2,
    isAbandoned: async (folder) => {
      judged.push(path.basename(folder));
      return path.basename(folder) !== 'instance-live';
    },
    snapshot: async (file) => fs.writeFile(file, 'fixture'),
    start: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
  });
  t.after(() => manager.close());
  assert.deepEqual((await fs.readdir(owned)).sort(), ['instance-dead1', 'instance-dead2', 'instance-live', 'notes']);
  const first = await manager.open({ id: 'a', label: 'A' });
  const after = (await fs.readdir(owned)).sort();
  assert.equal(after.includes('instance-dead1'), false);
  assert.equal(after.includes('instance-dead2'), false);
  assert.ok(after.includes('instance-live'), 'a folder a running runtime uses is kept');
  assert.ok(after.includes('notes'), 'a folder that is not a snapshot is not touched');
  assert.equal(after.filter((name) => name.startsWith('instance-')).length, 2, 'the live one and the one just created');
  assert.deepEqual(judged.sort(), ['instance-dead1', 'instance-dead2', 'instance-live']);
  // Later launches do not judge the folders again.
  await manager.open({ id: 'b', label: 'B' });
  assert.equal(judged.length, 3);
  assert.equal(first.created, true);
});

test('a first launch keeps the folder another runtime of the project is still copying its state into', async (t) => {
  const owned = await makeTemporaryDirectory(path.join(os.tmpdir(), 'persona-runtimes-'));
  t.after(() => fs.rm(owned, { recursive: true, force: true }));
  const copying = Promise.withResolvers();
  const release = Promise.withResolvers();
  const manager = (snapshot) =>
    createPersonaContexts({
      directory: owned,
      snapshot,
      // The start of an instance needs the state its snapshot wrote.
      start: async ({ file }) => ({ url: 'http://127.0.0.1:1/' + (await fs.readFile(file, 'utf8')), close: () => {} }),
    });
  const first = manager(async (file) => {
    copying.resolve(path.dirname(file));
    await release.promise;
    await fs.writeFile(file, 'first');
  });
  const second = manager((file) => fs.writeFile(file, 'second'));
  t.after(() => {
    release.resolve();
    return Promise.all([first.close(), second.close()]);
  });
  const opening = first.open({ id: 'one', label: 'One' });
  const folder = await copying.promise;
  assert.match((await second.open({ id: 'one', label: 'One' })).origin, /second$/);
  assert.ok((await fs.stat(folder)).isDirectory(), 'the folder of the launch in progress is still there');
  release.resolve();
  assert.match((await opening).origin, /first$/);
});

test('a snapshot folder is abandoned once it has settled and no runtime holds its state file', async (t) => {
  const folder = await makeTemporaryDirectory(path.join(os.tmpdir(), 'instance-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'state.json');
  await fs.writeFile(file, '{}');
  assert.equal(await abandonedSnapshot(folder), false, 'a folder that just changed may belong to a launch in progress');
  const old = new Date(Date.now() - 60 * 60_000);
  for (const entry of [file, folder]) await fs.utimes(entry, old, old);
  assert.equal(await abandonedSnapshot(folder), true, 'the folder of a killed parent');
  const claim = await claimStateFile(file);
  try {
    assert.equal(await abandonedSnapshot(folder), false, 'a running runtime holds the state file');
  } finally {
    await claim.release();
  }
  assert.equal(await abandonedSnapshot(path.join(folder, 'gone')), false);
});

test('catalogue/default context limits are validated and resolved for CLI runtimes', async (t) => {
  for (const value of [null, [], { unknown: 1 }, { maxInstances: -1 }, { maxInstances: 1.5 }, { maxInstances: 33 }])
    assert.throws(() => personaContextSettings(value), /personaContexts/);
  assert.deepEqual(personaContextSettings({ maxInstances: 0 }), { maxInstances: 0 });
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'persona-config-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'paqvilo.config.yml');
  await fs.writeFile(
    file,
    `defaults:\n  mirage:\n    personaContexts:\n      maxInstances: 2\nsites:\n  demo:\n    source: portal\n    environments:\n      dev: https://example.test\n`,
  );
  const cfg = await loadConfig({ config: file, site: 'demo' }, {}, { checkSource: false });
  assert.deepEqual(cfg.mirageConfig.personaContexts, { maxInstances: 2 });
  await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('maxInstances: 2', 'maxInstances: -1'));
  await assert.rejects(loadConfig({ config: file, site: 'demo' }, {}, { checkSource: false }), /maxInstances/);
});
