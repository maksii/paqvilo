// @test-kind contract: status lists and keeps the record of a running runtime and removes the record of one that has ended
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { discoveries, miragePaths, stopOwnedSessions } from '../lense/commands/mirage.mjs';
import { tempDir } from './fixture.mjs';
import { workspace } from './helpers/mirage-in-process.mjs';

test('status prunes discoveries of exited runtimes and keeps live records', async (t) => {
  const discoveryRoot = await tempDir('paqvilo-dead-discovery-');
  t.after(() => fs.rm(discoveryRoot, { recursive: true, force: true }));
  // The largest PID the process APIs accept is above every platform's limit (Linux PID_MAX_LIMIT is 2^22; Windows
  // PIDs index a handle table far below 2^31), so it names no live process. An exited child's PID could already be
  // reused by another process when the record is checked, Windows reusing PIDs soonest.
  const dead = 2 ** 31 - 1;
  const file = (pid) => path.join(discoveryRoot, `session-${pid}.json`);
  for (const pid of [dead, process.pid])
    await fs.writeFile(file(pid), JSON.stringify({ pid, url: 'http://127.0.0.1:9/', sourceDir: discoveryRoot }));
  const sessions = await discoveries({ discoveryRoot }, { probe: false });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].pid, process.pid);
  await assert.rejects(fs.access(file(dead)), { code: 'ENOENT' });
  await fs.access(file(process.pid));
});

test('on Windows status removes the record of a runtime whose PID belongs to a later program', async (t) => {
  const discoveryRoot = await tempDir('paqvilo-reused-discovery-');
  t.after(() => fs.rm(discoveryRoot, { recursive: true, force: true }));
  const answering = http.createServer((request, response) => response.end('{}')).listen(0, '127.0.0.1');
  await once(answering, 'listening');
  t.after(() => answering.close());
  // Start times follow the clock on Linux, so an address that is in use always keeps its record.
  const busy = net.createServer((socket) => socket.on('error', () => {})).listen(0, '127.0.0.1');
  await once(busy, 'listening');
  t.after(() => busy.close());
  const file = path.join(discoveryRoot, `session-${process.pid}.json`);
  const silent = 'http://127.0.0.1:9/';
  /** The sessions status lists for this record when the process with its PID started `offset` ms after the write. */
  const listed = async (url, offset, options = {}) => {
    await fs.writeFile(file, JSON.stringify({ pid: process.pid, url, sourceDir: discoveryRoot }));
    const { mtimeMs } = await fs.stat(file);
    const startTimeOf = async () => (offset === null ? null : mtimeMs + offset);
    return discoveries({ discoveryRoot }, { platform: 'win32', startTimeOf, ...options });
  };
  const kept = [
    [silent, -60_000, 'its own runtime, too busy to answer'],
    [silent, null, 'a start time that cannot be read'],
    [`http://127.0.0.1:${answering.address().port}/`, 60_000, 'a runtime that answers'],
    [`http://127.0.0.1:${busy.address().port}/`, 60_000, 'a runtime that accepts connections and gives no answer'],
  ];
  for (const [url, offset, reason] of kept) {
    assert.equal((await listed(url, offset, { probeTimeout: 200 })).length, 1, reason);
    await fs.access(file);
  }
  assert.deepEqual(await listed(silent, 60_000), []);
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
});

// @test-kind contract: stop forgets a runtime whose PID was reused with all its records, and leaves the record of the runtime that has the PID now
for (const later of [false, true])
  test(`stop ${later ? 'keeps the discovery record of a later runtime under' : 'removes both records of a runtime that lost'} its PID`, async (t) => {
    const work = await workspace(t);
    const config = path.join(work.directory, 'paqvilo.config.yml');
    await work.writeCatalogue(config);
    const { pid } = await work.start(['--config', config]);
    const file = path.join(work.directory, '.paqvilo', 'simulator', `session-${pid}.json`);
    await work.host.runtime(pid).reusePid();
    // Another program started after the file was written; a later runtime wrote it after its own start.
    const { mtimeMs } = await fs.stat(file);
    const { alive, identityOf, kill } = work.host;
    const stopped = await stopOwnedSessions({
      paths: miragePaths(null, { config }),
      pids: [pid],
      alive,
      identityOf,
      kill,
      platform: 'win32',
      startTimeOf: async () => mtimeMs + (later ? -60_000 : 60_000),
    });
    assert.deepEqual(
      stopped.pruned.map((item) => [item.pid, item.reason]),
      [[pid, 'process ID now belongs to another program']],
    );
    assert.deepEqual(stopped.removedDiscoveries, later ? [] : [file]);
    await (later ? fs.access(file) : assert.rejects(fs.access(file), { code: 'ENOENT' }));
    assert.deepEqual(work.host.kills, []);
  });
