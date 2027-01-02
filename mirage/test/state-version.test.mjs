// @test-kind contract: a state written by another Paqvilo release is refused and left as it is, and the message says how to start a new one
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { paqviloCommand } from '../../lense/command-hint.mjs';
import { createSimulator } from '../api.mjs';
import { DataStore } from '../lib/data.mjs';
import { createSimulationPersistence } from '../lib/simulation-persistence.mjs';
import { STATE_VERSION } from '../lib/state-import.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const seed = (version) => ({
  ...(version === undefined ? {} : { version }),
  mappings: { item: { idColumn: 'itemid', entitySet: 'items' } },
  tables: { item: [{ itemid: 'one', name: 'Invented' }] },
  settings: { permissionMode: 'permissive' },
  simulator: { mode: 'local', pageMode: 'local', endpoints: [], identity: { id: null, roles: [] } },
});

/** The journal text a runtime writes for `state`, under the header of journal format `format`. */
function journal(state, format = STATE_VERSION) {
  const { tables, ...sections } = state;
  const lines = [
    { $paqvilo: `mirage-state-journal-v${format}` },
    { op: 'begin' },
    ...Object.entries(sections).map(([key, value]) => ({ op: 'section', key, value })),
    { op: 'table', table: 'item' },
    { op: 'insert', table: 'item', index: 0, row: tables.item[0] },
  ];
  const body = lines.map((line) => JSON.stringify(line) + '\n').join('');
  return body + JSON.stringify({ op: 'commit', digest: createHash('sha256').update(body).digest('hex') }) + '\n';
}

async function workspace(t) {
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-state-version-')));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'portal');
  await fs.mkdir(sourceDir);
  await fs.writeFile(path.join(sourceDir, 'website.yml'), 'adx_websiteid: invented\nadx_name: Invented');
  const stateFile = path.join(root, 'state.json');
  return {
    root,
    stateFile,
    start: () => createSimulator({ sourceDir, projectRoot: root, stateFile, port: 0, watch: false }),
  };
}

const refusal =
  (stateFile, by = 'a newer') =>
  (error) => {
    assert.equal(error.code, 'StateVersion');
    assert.ok(error.message.includes(`${stateFile} was written by ${by} Paqvilo`), error.message);
    if (by === 'an earlier')
      assert.ok(
        error.message.includes(
          `clear this one with: ${paqviloCommand(['mirage', 'reset'], { extra: ['--state', stateFile] })} (or pass`,
        ),
        error.message,
      );
    return true;
  };

for (const [name, text, by] of [
  ['a state file of a later version', JSON.stringify(seed(99))],
  ['a journal of a later state version', journal(seed(99))],
  ['a journal of a later format', journal(seed(STATE_VERSION), STATE_VERSION + 1)],
  ['a journal of a much later format', journal(seed(STATE_VERSION), 12)],
  // 1.0.0 wrote version 1, and journals of the formats 1 to 3.
  ['a state file of 1.0.0', JSON.stringify(seed(1)), 'an earlier'],
  ...[1, 2, 3].map((format) => [`a journal v${format} of 1.0.0`, journal(seed(1), format), 'an earlier']),
])
  test(`${name} is refused by every reader and left as it is`, async (t) => {
    const { root, stateFile, start } = await workspace(t);
    await fs.writeFile(stateFile, text);
    const files = await fs.readdir(root);
    await assert.rejects(readStateFile(stateFile), refusal(stateFile, by));
    await assert.rejects(readStateFile(stateFile, { sections: ['simulator'] }), refusal(stateFile, by));
    await assert.rejects(new DataStore({ file: stateFile }).init(), refusal(stateFile, by));
    await assert.rejects(start(), refusal(stateFile, by));
    assert.equal(await fs.readFile(stateFile, 'utf8'), text);
    assert.deepEqual(await fs.readdir(root), files);
  });

test('a state without a version, which a person wrote, and one of the current version open, from a file or a journal', async (t) => {
  for (const version of [undefined, STATE_VERSION])
    for (const text of [JSON.stringify(seed(version)), journal(seed(version))]) {
      const { stateFile } = await workspace(t);
      await fs.writeFile(stateFile, text);
      assert.deepEqual((await readStateFile(stateFile)).tables, seed().tables);
      const store = await new DataStore({ file: stateFile }).init();
      assert.equal(store.state.tables.item[0].name, 'Invented');
      assert.equal(store.state.version, STATE_VERSION);
      store.closeRecordStorage();
    }
});

test('the initial state of a project may name an earlier version: the file gets the current one', async (t) => {
  const { stateFile } = await workspace(t);
  const store = await new DataStore({ file: stateFile, state: seed(1) }).init();
  store.closeRecordStorage();
  assert.equal((await readStateFile(stateFile)).version, STATE_VERSION);
});

test('importing a state of another version is refused and changes nothing', async (t) => {
  const { stateFile, start } = await workspace(t);
  await fs.writeFile(stateFile, JSON.stringify(seed()));
  const simulator = await start();
  ownedFixture(t).add(() => simulator.close());
  const send = (state) =>
    fetch(`${simulator.url}/_sim/api/state/import`, {
      method: 'POST',
      headers: { 'x-sim-csrf': simulator.csrf, 'content-type': 'application/json' },
      body: JSON.stringify(state),
    });
  const before = [await fs.readFile(stateFile, 'utf8'), simulator.store.snapshot()];
  for (const [version, by] of [
    [99, 'a newer'],
    [1, 'an earlier'],
  ]) {
    const refused = await send({ ...seed(version), tables: { item: [] } });
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), new RegExp(`written by ${by} Paqvilo \\(state version ${version}\\)`));
  }
  assert.deepEqual([await fs.readFile(stateFile, 'utf8'), simulator.store.snapshot()], before);
  assert.equal((await send(seed())).status, 200);
});

test('a pending pack transaction of a later release is not recovered', async (t) => {
  const { stateFile } = await workspace(t);
  const token = '11111111-1111-4111-8111-111111111111',
    digest = (text) => createHash('sha256').update(text).digest('hex'),
    companion = (suffix) => `${stateFile}.paqvilo-${token}.${suffix}`,
    [before, after] = [seed(), seed(99)].map((state) => JSON.stringify(state));
  const entry = {
    file: stateFile,
    temp: companion('tmp'),
    backup: companion('bak'),
    before: digest(before),
    after: digest(after),
  };
  const files = {
    [stateFile]: after,
    [entry.backup]: before,
    [`${stateFile}.pack-transaction.json`]: JSON.stringify({ version: 1, token, phase: 'prepared', entries: [entry] }),
  };
  for (const [file, text] of Object.entries(files)) await fs.writeFile(file, text);
  const storage = await createSimulationPersistence({
    settings: { level: 'simulation' },
    packs: [],
    stateFile,
  });
  await assert.rejects(storage.load(seed()), refusal(stateFile));
  for (const [file, text] of Object.entries(files)) assert.equal(await fs.readFile(file, 'utf8'), text);
});
