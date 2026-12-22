// @test-kind contract: Paqvilo's own state file (docs/state-storage.md): a killed process keeps every acknowledged save, whatever it was writing
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DataStore, emptyState } from '../lib/data.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const CHILD = fileURLToPath(new URL('./support/state-crash-child.mjs', import.meta.url));

/** Runs the child until it has acknowledged `count` more jobs, kills it and answers the last one and how each was saved. */
async function killedAfter(file, count) {
  const child = spawn(process.execPath, [CHILD, file], { stdio: ['ignore', 'pipe', 'pipe'] });
  const modes = [];
  let last = 0,
    errors = '';
  child.stderr.setEncoding('utf8').on('data', (text) => (errors += text));
  const exited = once(child, 'exit');
  for await (const line of createInterface({ input: child.stdout })) {
    const [number, mode] = line.split(' ');
    last = Number(number);
    if (modes.push(mode) === count) child.kill('SIGKILL');
  }
  const [code, signal] = await exited;
  assert.ok(modes.length >= count, `the child ended early (${code}, ${signal}): ${errors}`);
  return { acknowledged: last, modes };
}

test('a process killed during its jobs reopens with every acknowledged save', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'state-crash-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.json'),
    state = emptyState();
  for (const name of ['job', 'done', 'service', 'other'])
    state.mappings[name] = { logicalName: name, entitySet: `${name}s`, idColumn: `${name}id`, fields: {} };
  Object.assign(state.tables, {
    job: [{ jobid: 'current', number: 0 }],
    done: [],
    service: [],
    other: Array.from({ length: 50 }, (_, index) => ({ otherid: `o${index}`, text: 'invented' })),
  });
  state.dataverse = { sequences: { job: 0 }, padding: 'x'.repeat(8192) };
  const persistence = { journalThresholdBytes: 0 },
    first = await new DataStore({ file, state, persistence }).init();
  first.close();
  // The larger counts pass several compactions of the journal; every start continues on what the last kill left.
  for (const count of [1, 4, 30, 3, 47, 26]) {
    const { acknowledged, modes } = await killedAfter(file, count);
    assert.ok(modes.includes('journal'), 'the kill interrupts a process that journals its jobs');
    const store = await new DataStore({ file, persistence }).init();
    try {
      const saved = store.state.dataverse.sequences.job;
      // The job after the last acknowledged one may have been saved too, but only as a whole.
      assert.ok(saved === acknowledged || saved === acknowledged + 1, `${saved} saved, ${acknowledged} acknowledged`);
      assert.equal(store.state.tables.job[0].number, saved);
      assert.deepEqual(
        store.state.tables.done.map((row) => row.number),
        Array.from({ length: saved }, (_, index) => index + 1),
      );
      // The service's own commit precedes the one of the job that waits for it.
      const services = store.state.tables.service.map((row) => row.serviceid),
        finished = Array.from({ length: Math.floor(saved / 3) }, (_, index) => `s${(index + 1) * 3}`);
      assert.deepEqual([...new Set(services)].slice(0, finished.length), finished);
      assert.deepEqual(store.state.tables.other, state.tables.other);
      await store.transact(() => (store.state.settings.reopened = acknowledged), { tracked: true });
    } finally {
      store.close();
    }
    // A lock record cut while it was staged names no owner, so a start leaves it; it locks nothing.
    const left = (await fs.readdir(root)).filter((name) => name !== 'state.json' && !name.endsWith('.owner'));
    assert.deepEqual(left, [], 'the lock and the unpublished checkpoint of the killed writer are gone');
  }
});
