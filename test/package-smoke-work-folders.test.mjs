// @test-kind tooling: the work directories of the package smoke and the package cache primer (scripts/work-folders.mjs): removal on every exit path and the sweep of what killed runs left
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { tempDirSync } from './fixture.mjs';
import { processIdentity } from '../lense/process-identity.mjs';
import { withWorkDirectory } from '../scripts/package-smoke.mjs';

const linkType = process.platform === 'win32' ? 'junction' : 'dir';
function stateFolder(t) {
  const base = tempDirSync('paq-work-folders-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const parent = path.join(base, 'distribution');
  fs.mkdirSync(parent);
  return { base, parent };
}
/** A work folder as a run leaves it, with the owner record it wrote (none for a folder of an earlier version). */
function leftover(parent, name, record) {
  const folder = path.join(parent, name);
  fs.mkdirSync(path.join(folder, 'project', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'project', 'node_modules', 'bulk.bin'), 'bulk');
  if (record) fs.writeFileSync(path.join(folder, 'owner.json'), JSON.stringify(record));
  return folder;
}
// The PID of an ended process that no process started meanwhile can get: a number above every PID that Linux (at
// most 4194304), macOS (99999) and Windows give. The system answers for it as for the PID of any process that is gone.
const ENDED_PID = 2 ** 31 - 1;
/** A stand-in for the process: it records the exit code instead of ending the test process. */
function processEvents() {
  const events = new EventEmitter();
  events.exited = [];
  events.exit = (code) => events.exited.push(code);
  return events;
}
const quiet = { report: () => {} };
// A process listing without any other process of the tool: what a machine shows when no smoke runs.
const idle = { processes: async () => [{ pid: process.pid, startedAt: 0, text: 'node scripts/package-smoke.mjs' }] };

test('a smoke run removes the work directory a dead owner left and keeps the one a live process owns', async (t) => {
  const { parent } = stateFolder(t);
  const dead = ENDED_PID;
  const killed = leftover(parent, `smoke-${dead}-AbCdEf`, { pid: dead, identity: 'started long ago' });
  const live = leftover(parent, `smoke-${process.pid}-GhIjKl`, {
    pid: process.pid,
    identity: processIdentity(process.pid),
  });
  // What the sweep must never touch: the kept evidence, the primer's folders and anything it did not name itself.
  fs.mkdirSync(path.join(parent, 'last'));
  fs.writeFileSync(path.join(parent, 'last', 'paqvilo-0.0.0.tgz'), 'archive');
  const primer = leftover(parent, `cache-${dead}-AbCdEf`, { pid: dead, identity: 'started long ago' });
  const notes = leftover(parent, 'smoke-investigation-notes');
  let own;
  await withWorkDirectory(
    parent,
    async (work) => {
      own = work;
      assert.equal(fs.existsSync(killed), false, 'the leftover of the dead owner is gone before the run works');
      assert.equal(fs.existsSync(live), true, 'the folder of a live owner stays');
    },
    quiet,
  );
  assert.equal(fs.existsSync(own), false, 'the run removes its own directory');
  assert.deepEqual(fs.readdirSync(parent).sort(), [
    path.basename(primer),
    'last',
    path.basename(live),
    path.basename(notes),
  ]);
  assert.equal(fs.readFileSync(path.join(parent, 'last', 'paqvilo-0.0.0.tgz'), 'utf8'), 'archive');
  assert.equal(fs.readFileSync(path.join(live, 'project', 'node_modules', 'bulk.bin'), 'utf8'), 'bulk');
});

test('a PID that now names another process does not keep the directory of the process that ended', async (t) => {
  const { parent } = stateFolder(t);
  // This PID runs, but with another start identity than the record: the recorded owner has ended.
  const reused = leftover(parent, `smoke-${process.pid}-AbCdEf`, { pid: process.pid, identity: 'another start' });
  await withWorkDirectory(parent, async () => {}, quiet);
  assert.equal(fs.existsSync(reused), false);
});

test('a directory without an owner record goes only when no other process runs the smoke or names it', async (t) => {
  const { parent } = stateFolder(t);
  const name = 'smoke-AbC123';
  const folder = leftover(parent, name);
  const listings = [
    [null, 'the listing failed'],
    [[{ pid: 4, startedAt: 0, text: 'node D:\\checkout\\scripts\\package-smoke.mjs' }], 'another smoke runs'],
    [[{ pid: 4, startedAt: 0, text: `node npm-cli.js install --prefix ${name}\\project` }], 'a process names it'],
  ];
  for (const [listed, reason] of listings) {
    await withWorkDirectory(parent, async () => {}, { ...quiet, processes: async () => listed });
    assert.equal(fs.existsSync(path.join(folder, 'project', 'node_modules', 'bulk.bin')), true, reason);
  }
  // A name that carries the PID of an ended process needs no listing.
  const ended = leftover(parent, `smoke-${ENDED_PID}-AbCdEf`);
  const reports = [];
  await withWorkDirectory(parent, async () => {}, {
    report: (text) => reports.push(text),
    processes: async () => {
      throw new Error('Invented listing failure');
    },
  });
  assert.equal(fs.existsSync(ended), false);
  assert.equal(fs.existsSync(folder), true, 'a listing that fails keeps the folder without a record');
  await withWorkDirectory(parent, async () => {}, { ...quiet, ...idle });
  assert.deepEqual(fs.readdirSync(parent), [], 'removed once the listing shows no process of the tool');
  assert.match(reports.join('\n'), /Removed 1 leftover smoke-\* folder/);
});

test('a link is removed as a link: neither a linked name nor a link inside a leftover reaches its target', async (t) => {
  const { base, parent } = stateFolder(t);
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(outside, 'deep'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'deep', 'keep.txt'), 'outside the state folder');
  const dead = ENDED_PID;
  // A name of the tool that is a link, and a link below the folder of a dead owner.
  fs.symlinkSync(outside, path.join(parent, `smoke-${dead}-LiNkEd`), linkType);
  const killed = leftover(parent, `smoke-${dead}-AbCdEf`, { pid: dead, identity: 'started long ago' });
  fs.symlinkSync(outside, path.join(killed, 'project', 'node_modules', 'linked'), linkType);
  await withWorkDirectory(parent, async () => {}, quiet);
  assert.deepEqual(fs.readdirSync(parent), []);
  assert.equal(fs.readFileSync(path.join(outside, 'deep', 'keep.txt'), 'utf8'), 'outside the state folder');
  assert.deepEqual(fs.readdirSync(outside), ['deep']);
});

test('a state folder that is a link is swept only inside its real path', async (t) => {
  const { base } = stateFolder(t);
  const real = path.join(base, 'real-state');
  fs.mkdirSync(real);
  const dead = ENDED_PID;
  const killed = leftover(real, `smoke-${dead}-AbCdEf`, { pid: dead, identity: 'started long ago' });
  const linked = path.join(base, 'linked-state');
  fs.symlinkSync(real, linked, linkType);
  const { leftoverWorkFolders } = await import('../scripts/work-folders.mjs');
  const found = await leftoverWorkFolders(linked, { prefix: 'smoke-', scripts: ['package-smoke.mjs'] });
  assert.equal(found.parent, fs.realpathSync(real));
  assert.deepEqual(
    found.leftovers.map((entry) => path.join(found.parent, entry.name)),
    [fs.realpathSync(killed)],
  );
  assert.equal(fs.existsSync(killed), true, 'listing removes nothing');
});

test('an interrupted smoke run leaves nothing: a signal and the process exit remove the work directory', async (t) => {
  const { parent } = stateFolder(t);
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
    ['exit', undefined],
  ]) {
    const events = processEvents();
    await withWorkDirectory(
      parent,
      async (work) => {
        fs.mkdirSync(path.join(work, 'bootstrap', 'node_modules'), { recursive: true });
        fs.writeFileSync(path.join(work, 'bootstrap', 'node_modules', 'bulk.bin'), 'bulk');
        events.emit(signal);
        assert.equal(fs.existsSync(work), false, `${signal} removes the directory before the process ends`);
        assert.deepEqual(events.exited, code === undefined ? [] : [code]);
      },
      { ...quiet, events },
    );
    assert.deepEqual(fs.readdirSync(parent), []);
    assert.deepEqual(
      ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'].map((name) => events.listenerCount(name)),
      [0, 0, 0, 0],
      'a finished run leaves no listener',
    );
  }
});

test('a failed smoke run removes its directory, and a kept one stays until the user deletes it', async (t) => {
  const { parent } = stateFolder(t);
  await assert.rejects(
    withWorkDirectory(
      parent,
      async () => {
        throw new Error('Invented smoke failure');
      },
      quiet,
    ),
    /Invented smoke failure/,
  );
  assert.deepEqual(fs.readdirSync(parent), []);
  const reports = [];
  let kept;
  await withWorkDirectory(parent, async (work) => (kept = work), { keep: true, report: (text) => reports.push(text) });
  assert.deepEqual(reports, [`Kept smoke work directory: ${kept}`]);
  // Later runs, also once this process has ended, leave what the user asked to keep.
  await withWorkDirectory(parent, async () => {}, { ...quiet, ...idle, alive: () => false, running: () => false });
  assert.deepEqual(fs.readdirSync(parent), [path.basename(kept)]);
});

test('the cache primer sweeps and removes its own directories by the same rule, and never those of the smoke', async (t) => {
  const { withPreparation } = await import('../scripts/prime-package-cache.mjs');
  const { parent } = stateFolder(t);
  const dead = ENDED_PID;
  const killed = leftover(parent, `cache-${dead}-AbCdEf`, { pid: dead, identity: 'started long ago' });
  const legacy = leftover(parent, 'cache-AbC123');
  const smoke = leftover(parent, `smoke-${dead}-AbCdEf`, { pid: dead, identity: 'started long ago' });
  const events = processEvents();
  await withPreparation(
    parent,
    async (preparation) => {
      assert.equal(path.dirname(preparation), parent);
      assert.match(path.basename(preparation), new RegExp(`^cache-${process.pid}-[A-Za-z0-9]{6}$`));
      assert.equal(fs.existsSync(killed), false);
      assert.equal(fs.existsSync(legacy), false);
      events.emit('SIGINT');
      assert.equal(fs.existsSync(preparation), false, 'an interrupted primer leaves nothing');
      assert.deepEqual(events.exited, [130]);
    },
    { ...quiet, ...idle, keep: false, events },
  );
  assert.deepEqual(fs.readdirSync(parent), [path.basename(smoke)]);
});

test('an owner record is read only as a file of the folder itself: a link of that name names no owner', async (t) => {
  const { base, parent } = stateFolder(t);
  const { leftoverWorkFolders } = await import('../scripts/work-folders.mjs');
  // A record that keeps a folder for good, in the folder itself and elsewhere behind a link named like a record.
  const record = JSON.stringify({ kept: true });
  const elsewhere = path.join(base, 'elsewhere.json');
  fs.writeFileSync(elsewhere, record);
  leftover(parent, 'smoke-AbC123', { kept: true });
  const linked = leftover(parent, 'smoke-DeF456');
  try {
    fs.symlinkSync(elsewhere, path.join(linked, 'owner.json'), 'file');
  } catch (error) {
    t.skip(`no file link on this host (${error.code})`);
    return;
  }
  const found = await leftoverWorkFolders(parent, { prefix: 'smoke-', scripts: ['package-smoke.mjs'] }, idle);
  assert.deepEqual(found.kept, ['smoke-AbC123'], 'the record of the folder itself keeps it');
  assert.deepEqual(found.leftovers, [
    { name: 'smoke-DeF456', link: false, reason: 'it has no owner record and no process runs its tool' },
  ]);
  assert.equal(fs.readFileSync(elsewhere, 'utf8'), record, 'what the link names is as it was');
});
