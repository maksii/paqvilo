// @test-kind contract: a plain JSON state of 1 to 16 MiB, as a higher journal threshold leaves it, becomes a journal with the first write and by nothing else (mirage/docs/state-storage.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { readStateFile, copyState } from '../api.mjs';
import { smallPortal } from '../../test/helpers/small-portal.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { solutionProject, SOLUTION_FILES } from './support/solution-project.mjs';

const JOURNAL = 'mirage-state-journal-v4';
const EARLIER = { persistence: { journalThresholdBytes: 16 * 1024 * 1024 } };
const FILES = {
  ...SOLUTION_FILES,
  'portal/website.yml': 'adx_websiteid: 77777777-7777-4777-8777-777777777777\nadx_name: Contoso\n',
  'portal/web-pages/Home.webpage.yml':
    'adx_webpageid: 77777777-7777-4777-8777-777777777702\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\n',
};

/** A project whose state is one JSON document of several MiB with the contact Alex. */
async function earlierState(t) {
  const project = await solutionProject(t, FILES);
  const sim = await project.start(EARLIER);
  await sim.store.create('contact', { fullname: 'Alex Contoso' }, { admin: true });
  await sim.close();
  const bytes = await fs.readFile(project.stateFile);
  assert.ok(bytes.length > 1024 * 1024 && bytes.length < 16 * 1024 * 1024, `${bytes.length} bytes`);
  assert.equal(JSON.parse(bytes.toString()).tables.contact.length, 1);
  const isUnchanged = async () => bytes.equals(await fs.readFile(project.stateFile));
  return { ...project, bytes, isUnchanged };
}
const names = (state) => state.tables.contact.map((row) => row.fullname);

test(
  'reads, a copy, preflight, status and a failed start leave a plain JSON state as it is',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { root, stateFile, start, isUnchanged } = await earlierState(t);
    assert.deepEqual(names(await readStateFile(stateFile)), ['Alex Contoso']);
    const copy = path.join(root, 'copy', 'state.json');
    await copyState(stateFile, copy);
    assert.ok((await fs.readFile(copy)).equals(await fs.readFile(stateFile)), 'a copy keeps the format');
    assert.ok(await isUnchanged());

    const { run } = smallPortal(t, { catalogue: { sites: {} } });
    for (const [command, ...args] of [
      ['preflight', '--source', path.join(root, 'portal'), '--state', stateFile],
      ['status'],
    ]) {
      const { status, stdout, stderr } = await run('mirage', command, ...args);
      assert.equal(status, 0, stdout + stderr);
      assert.ok(await isUnchanged(), command);
    }

    const occupied = net.createServer().listen(0, '127.0.0.1');
    await once(occupied, 'listening');
    ownedFixture(t).add(() => new Promise((resolve) => occupied.close(resolve)));
    await assert.rejects(start({ port: occupied.address().port }), { code: 'EADDRINUSE' });
    assert.ok(await isUnchanged(), 'failed start');
  },
);

test(
  'the first write carries every section over, and the export stays plain JSON',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { stateFile, start, bytes } = await earlierState(t);
    const sim = await start();
    await sim.store.create('contact', { fullname: 'Blake Contoso' }, { admin: true });
    assert.ok((await fs.readFile(stateFile, 'utf8')).slice(0, 80).includes(JOURNAL));
    const before = JSON.parse(bytes.toString());
    const after = await readStateFile(stateFile);
    assert.deepEqual(names(after), ['Alex Contoso', 'Blake Contoso']);
    assert.deepEqual(
      Object.keys(before).filter((section) => !(section in after)),
      [],
    );
    for (const section of ['mappings', 'dataverse', 'permissions', 'settings'])
      assert.deepEqual(after[section], before[section], section);
    for (const [table, rows] of Object.entries(before.tables))
      // The new contact has address rows of its own.
      assert.deepEqual(after.tables[table].slice(0, rows.length), rows, table);

    const exported = await (await fetch(`${sim.url}/_sim/api/state/export`)).text();
    assert.deepEqual(names(JSON.parse(exported)), ['Alex Contoso', 'Blake Contoso']);
  },
);
