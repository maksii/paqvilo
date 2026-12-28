// @test-kind contract: record ownership, publication, migration and live-reader leases preserve persistent state integrity
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  RecordFileLease,
  collectRecordGarbage,
  stateRecordOwner,
  openRecordReader,
  claimRecordDirectory,
  waitOutSharingHold,
} from '../lib/record-file-lease.mjs';
import * as leaseModule from '../lib/record-file-lease.mjs';
import { RecordPageSession } from '../lib/record-tables.mjs';
import { encodeRecordReferences, decodeRecordReferences, restoreRecordReferences } from '../lib/record-state.mjs';
import { withoutWaits } from './support/held-file.mjs';

// The Windows short (8.3) name of a path. The path reaches cmd.exe through the environment, so `&`, `^` or `%` in a
// user's temporary folder is not parsed as command syntax.
const shortName = (file) =>
  execFileSync(
    process.env.ComSpec ?? 'cmd.exe',
    ['/d', '/v:off', '/c', 'for %I in ("%PAQ_TEST_SHORT_PATH%") do @echo %~sI'],
    {
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      windowsHide: true,
      env: { ...process.env, PAQ_TEST_SHORT_PATH: file },
    },
  ).trim();

test('a file replaced during opening is rejected and its handle is closed', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'invented-record-open-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'lease');
  fs.writeFileSync(file, 'Original');
  let closed = 0;
  assert.throws(
    () =>
      openRecordReader(file, {
        ...fs,
        openSync(...args) {
          const fd = fs.openSync(...args);
          fs.renameSync(file, file + '.old');
          fs.writeFileSync(file, 'Replacement');
          return fd;
        },
        closeSync(fd) {
          closed++;
          fs.closeSync(fd);
        },
      }),
    { code: 'StateIntegrity' },
  );
  assert.equal(closed, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), 'Replacement');
});

test('directory aliases share canonical record ownership, leases and publication identity', async (t) => {
  const root = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'invented-record-paths-')));
  ownedFixture(t).remove(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'canonical-directory'),
    link = path.join(root, 'directory-alias');
  fs.mkdirSync(target);
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  const aliases = [link];
  if (process.platform === 'win32') {
    const short = shortName(target);
    if (short !== target) aliases.push(short);
  }
  const session = new RecordPageSession(target, { stateOwner: path.join(target, 'state.json') });
  ownedFixture(t).add(() => session.close());
  const rows = session.from([{ id: 'invented-row', value: 'Retained' }], { primaryKey: 'id' });
  for (const alias of aliases) {
    assert.equal(stateRecordOwner(path.join(alias, 'state.json')), stateRecordOwner(path.join(target, 'state.json')));
    const reader = new RecordPageSession(alias, { stateOwner: path.join(alias, 'state.json') });
    ownedFixture(t).add(() => reader.close());
    assert.equal(reader.directory, target);
    assert.equal(reader.lease.directory, target);
    assert.doesNotThrow(() =>
      encodeRecordReferences({ tables: { item: rows } }, { directory: alias, ownerKey: reader.ownerKey }),
    );
    const [restored] = await reader.restoreMany([session.describe(rows)]);
    assert.equal(restored[0].value, 'Retained');
  }
});

test('collection preserves committed files and every active reader, then reclaims closed and dead owners', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'invented-record-leases-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = Array.from({ length: 4 }, () => randomUUID() + '.pages');
  for (const name of files) fs.writeFileSync(path.join(root, name), 'Invented');
  fs.writeFileSync(path.join(root, 'unrelated.txt'), 'Keep');
  const first = new RecordFileLease(root),
    second = new RecordFileLease(root);
  t.after(() => {
    first.close();
    second.close();
  });
  first.protect([files[1]]);
  second.protect([files[2]]);
  assert.deepEqual(await collectRecordGarbage(root, [files[0]]), { removed: 1, retained: 3 });
  first.close();
  assert.deepEqual(await collectRecordGarbage(root, [files[0]]), { removed: 1, retained: 2 });
  assert.deepEqual(await collectRecordGarbage(root, [files[0]], { isAlive: () => false }), { removed: 1, retained: 1 });
  assert.equal(fs.readFileSync(path.join(root, 'unrelated.txt'), 'utf8'), 'Keep');
});

test('a failed lease replacement retains its preceding protection and never admits an unprotected writer', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'invented-record-leases-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let fail = false;
  const lease = new RecordFileLease(root, {
    io: {
      ...fs,
      renameSync: (...args) => {
        if (fail) throw Error('Invented replacement');
        return fs.renameSync(...args);
      },
    },
  });
  t.after(() => lease.close());
  const first = randomUUID() + '.pages',
    second = randomUUID() + '.pages';
  lease.protect([first]);
  const before = fs.readFileSync(lease.file, 'utf8');
  fail = true;
  assert.throws(() => lease.protect([second]), /Invented replacement/);
  assert.equal(fs.readFileSync(lease.file, 'utf8'), before);
  assert.deepEqual([...lease.files], [first]);
  assert.equal(fs.readdirSync(root).filter((name) => name.endsWith('.tmp')).length, 0);
});

test('a lease replacement retries sharing holds and publishes the protected name once the rename lands', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'invented-record-lease-sharing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Backoff is recorded through the Atomics.wait mock, so the test measures no wall-clock time.
  t.mock.method(Atomics, 'wait', () => 'timed-out');
  let holds = 0;
  const lease = new leaseModule.RecordFileLease(root, {
    io: {
      ...fs,
      renameSync: (...args) => {
        if (holds < 2) {
          holds++;
          throw Object.assign(new Error('Invented sharing hold'), { code: 'EPERM' });
        }
        return fs.renameSync(...args);
      },
    },
  });
  t.after(() => lease.close());
  const name = randomUUID() + '.pages';
  lease.protect([name]);
  assert.equal(holds, 2);
  assert.deepEqual([...lease.files], [name]);
  assert.deepEqual(JSON.parse(fs.readFileSync(lease.file, 'utf8')).files, [name]);
  assert.deepEqual(fs.readdirSync(root), [path.basename(lease.file)]);
});

test('a lease replacement held beyond the attempt ceiling fails and keeps its preceding lease', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'invented-record-lease-held-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const waits = [];
  t.mock.method(Atomics, 'wait', (_array, _index, _value, milliseconds) => {
    waits.push(milliseconds);
    return 'timed-out';
  });
  let held = false,
    calls = 0;
  const lease = new leaseModule.RecordFileLease(root, {
    io: {
      ...fs,
      renameSync: (...args) => {
        if (!held) return fs.renameSync(...args);
        calls++;
        throw Object.assign(new Error('Invented sharing hold'), { code: 'EPERM' });
      },
    },
  });
  t.after(() => lease.close());
  const first = randomUUID() + '.pages',
    second = randomUUID() + '.pages';
  lease.protect([first]);
  const before = fs.readFileSync(lease.file, 'utf8');
  held = true;
  assert.throws(() => lease.protect([second]), { code: 'EPERM' });
  assert.equal(calls, 10); // The attempt ceiling for protect on a request's write path.
  assert.ok(
    waits.reduce((total, milliseconds) => total + milliseconds, 0) < 1000,
    'a request waits well under a second for a sharing hold',
  );
  assert.equal(fs.readFileSync(lease.file, 'utf8'), before);
  assert.deepEqual([...lease.files], [first]);
  assert.deepEqual(fs.readdirSync(root), [path.basename(lease.file)]);
});

const owned = (t, prefix) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};
// A journal entry: references leave the state as descriptors and return as placeholders.
const persisted = (rows) =>
  JSON.stringify(encodeRecordReferences({ op: 'section', key: 'state', value: { tables: { item: rows } } }));
const decoded = (text) => decodeRecordReferences(JSON.parse(text));
const marker = (directory) => JSON.parse(fs.readFileSync(path.join(directory, '.record-owner.json'), 'utf8'));
// The test decides the rename that replaces a record directory's owner marker. Windows refuses to replace a file that
// another process has open, and an on-access scanner can hold a freshly written marker for longer than the product's
// retry budget; the product then keeps the earlier, still valid marker by design. `refuse()` decides each attempt: a
// refusal is a sharing error, and a landed rename gives the marker the temporary's bytes and removes the temporary.
const ownMarkerReplace = (t, refuse = () => false) => {
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) !== '.record-owner.json') return rename(from, to);
    attempts++;
    if (refuse()) throw Object.assign(new Error('Invented sharing hold'), { code: 'EPERM' });
    fs.writeFileSync(to, fs.readFileSync(from));
    fs.rmSync(from);
  });
  return {
    attempts: () => attempts,
    land() {
      refuse = () => false;
    },
  };
};

test('a state and its record directory load together after moving and refuse another state', async (t) => {
  const root = owned(t, 'invented-record-move-');
  fs.mkdirSync(path.join(root, 'first'));
  const first = path.join(root, 'first', 'state.json');
  const session = new RecordPageSession(first + '.records', { stateOwner: first });
  const entry = persisted(session.from([{ id: 'kept', value: 'Retained' }], { primaryKey: 'id' }));
  session.close();
  fs.renameSync(path.join(root, 'first'), path.join(root, 'moved'));
  const moved = path.join(root, 'moved', 'state.json');
  const replace = ownMarkerReplace(t);
  const restored = await restoreRecordReferences(decoded(entry).value, moved + '.records', { stateOwner: moved });
  ownedFixture(t).add(() => restored.session.close());
  assert.equal(restored.state.tables.item[0].value, 'Retained');
  assert.equal(restored.session.ownedDirectory, true);
  assert.equal(replace.attempts(), 1, 'The moved state replaces its marker once.');
  assert.equal(marker(moved + '.records').state, stateRecordOwner(moved), 'The marker follows its state.');
  const fresh = new RecordPageSession(moved + '.records', { stateOwner: moved });
  ownedFixture(t).add(() => fresh.close());
  assert.equal(fresh.ownerKey, restored.session.ownerKey);
  assert.throws(
    () => new RecordPageSession(moved + '.records', { stateOwner: path.join(root, 'other.json') }),
    /different state/,
  );
  const foreign = JSON.parse(entry);
  foreign.recordRefs[0].table.owner = 'f'.repeat(64);
  await assert.rejects(
    restoreRecordReferences(decodeRecordReferences(foreign).value, moved + '.records', { stateOwner: moved }),
    /different state/,
  );
});

test('a directory published before owner keys loads after moving, keeps a marker it cannot replace and migrates it on the next open', async (t) => {
  const root = owned(t, 'invented-record-legacy-');
  fs.mkdirSync(path.join(root, 'first'));
  const first = path.join(root, 'first', 'state.json'),
    directory = first + '.records';
  const session = new RecordPageSession(directory, { stateOwner: first });
  const entry = persisted(session.from([{ id: 'legacy', value: 'Earlier' }], { primaryKey: 'id' }));
  session.close();
  const identity = path.join(fs.realpathSync.native(path.dirname(first)), 'state.json');
  const legacyKey = createHash('sha256')
    .update(process.platform === 'win32' ? identity.toLowerCase() : identity)
    .digest('hex');
  fs.writeFileSync(path.join(directory, '.record-owner.json'), JSON.stringify({ format: 1, key: legacyKey }));
  const legacy = JSON.parse(entry),
    descriptor = legacy.recordRefs[0].table;
  delete descriptor.owner;
  delete descriptor.aliases;
  for (const file of descriptor.files) {
    const bytes = fs.readFileSync(path.join(directory, file.name)).subarray(0, file.prefix.bytes);
    file.prefix = {
      format: 1,
      bytes: file.prefix.bytes,
      pages: file.prefix.pages,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }
  fs.renameSync(path.join(root, 'first'), path.join(root, 'moved'));
  const moved = path.join(root, 'moved', 'state.json');
  const restore = () =>
    restoreRecordReferences(decodeRecordReferences(structuredClone(legacy)).value, moved + '.records', {
      stateOwner: moved,
    });
  // Every replacement is refused for the whole retry budget; its backoff is recorded, not waited.
  const replace = ownMarkerReplace(t, () => true);
  t.mock.method(Atomics, 'wait', () => 'timed-out');
  const held = await restore();
  ownedFixture(t).add(() => held.session.close());
  assert.equal(held.state.tables.item[0].value, 'Earlier');
  assert.equal(held.session.ownedDirectory, true, 'The earlier marker still owns its directory.');
  assert.equal(replace.attempts(), 100, 'The replacement is retried for the whole budget.');
  assert.deepEqual(marker(moved + '.records'), { format: 1, key: legacyKey }, 'The earlier marker is kept as it was.');
  assert.deepEqual(
    fs.readdirSync(moved + '.records').filter((name) => name.endsWith('.tmp')),
    [],
    'The refused temporary is removed.',
  );
  held.session.close();
  // The next open migrates the kept marker once a replacement lands.
  replace.land();
  const restored = await restore();
  ownedFixture(t).add(() => restored.session.close());
  const rows = restored.state.tables.item;
  assert.equal(rows[0].value, 'Earlier');
  assert.equal(replace.attempts(), 101);
  assert.deepEqual(marker(moved + '.records'), { format: 2, key: legacyKey, state: stateRecordOwner(moved) });
  const republished = restored.session.describe(rows);
  assert.equal(republished.owner, legacyKey);
  assert.equal(republished.aliases, false);
  assert.ok(republished.files.every((file) => file.prefix.format === 2));
});

// @test-kind contract+security: controlled sharing failures recover migration without overwriting changed ownership or losing the valid preceding marker
test('owner migration retries sharing failures, bounds refusal and preserves concurrent ownership', (t) => {
  const key = 'a'.repeat(64);
  const waits = [];
  t.mock.method(Atomics, 'wait', (_array, _index, _value, milliseconds) => {
    waits.push(milliseconds);
    return 'timed-out';
  });
  // A replace that reaches the marker lands through the test, so no other process holding the new marker decides it.
  const landing = ownMarkerReplace(t);
  const migration = (name, rename) => {
    const directory = owned(t, 'invented-owner-' + name + '-');
    const file = path.join(directory, '.record-owner.json');
    fs.writeFileSync(file, JSON.stringify({ format: 1, key }));
    const location = stateRecordOwner(path.join(directory, 'state.json'));
    let attempts = 0;
    const claim = () => {
      const replace = fs.renameSync;
      fs.renameSync = (...args) => rename(++attempts, file, replace, ...args);
      try {
        return claimRecordDirectory(directory, { ownerKey: key, location });
      } finally {
        fs.renameSync = replace;
      }
    };
    return { directory, file, location, claim, attempts: () => attempts };
  };
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const before = [];
    const recovered = migration('recover', (attempt, file, replace, ...args) => {
      before.push({
        marker: JSON.parse(fs.readFileSync(file, 'utf8')),
        next: JSON.parse(fs.readFileSync(args[0], 'utf8')),
      });
      if (attempt < 3) throw Object.assign(Error('Invented sharing conflict'), { code });
      return replace(...args);
    });
    const landed = landing.attempts();
    assert.deepEqual(recovered.claim(), { key, owned: true });
    assert.deepEqual(marker(recovered.directory), { format: 2, key, state: recovered.location });
    assert.equal(recovered.attempts(), 3);
    assert.deepEqual(fs.readdirSync(recovered.directory), ['.record-owner.json']);
    assert.equal(landing.attempts() - landed, 1, 'only the third attempt replaces the marker');
    assert.deepEqual(
      before,
      Array.from({ length: 3 }, () => ({
        marker: { format: 1, key },
        next: { format: 2, key, state: recovered.location },
      })),
      'the earlier marker stays as it was until the replacement lands',
    );
  }
  for (const [failure, attempts] of [
    [Object.assign(Error('Invented permanent sharing conflict'), { code: 'EPERM' }), 100],
    [Object.assign(Error('Invented disk refusal'), { code: 'EIO' }), 1],
    [null, 1],
    [undefined, 1],
  ]) {
    const refused = migration('refuse', () => {
      throw failure;
    });
    waits.length = 0;
    const landed = landing.attempts();
    assert.deepEqual(refused.claim(), { key, owned: true });
    assert.equal(landing.attempts(), landed, 'a refused replacement never reaches the marker');
    assert.equal(refused.attempts(), attempts);
    assert.equal(waits.length, attempts - 1, 'one requested wait between each retry');
    assert.ok(
      waits.every((milliseconds) => milliseconds <= 100),
      'no requested wait exceeds the 100 ms cap',
    );
    assert.ok(
      waits.reduce((total, milliseconds) => total + milliseconds, 0) < 10000,
      'the requested waiting stays below ten seconds',
    );
    assert.deepEqual(marker(refused.directory), { format: 1, key });
    assert.deepEqual(fs.readdirSync(refused.directory), ['.record-owner.json']);
  }
  const replacement = { format: 2, key: 'b'.repeat(64), state: 'c'.repeat(64) };
  const raced = migration('race', (attempt, file) => {
    fs.writeFileSync(file, JSON.stringify(replacement));
    throw Object.assign(Error('Invented sharing conflict after another publication'), { code: 'EPERM' });
  });
  const landed = landing.attempts();
  assert.throws(raced.claim, { code: 'StateIntegrity' });
  assert.equal(landing.attempts(), landed, 'the changed ownership is never replaced');
  assert.equal(raced.attempts(), 1);
  assert.deepEqual(marker(raced.directory), replacement);
  assert.deepEqual(fs.readdirSync(raced.directory), ['.record-owner.json']);
});

test(
  'state identity resolves the letter case and short name of an existing state file',
  { skip: process.platform !== 'win32' },
  (t) => {
    const root = owned(t, 'invented-record-identity-');
    const file = path.join(root, 'Invented Long State Name.json');
    fs.writeFileSync(file, '{}');
    const short = shortName(file);
    for (const alias of [file.toUpperCase(), short])
      assert.equal(stateRecordOwner(alias), stateRecordOwner(file), alias);
  },
);

test('owner publication without hard links creates the marker exclusively once', (t) => {
  const root = owned(t, 'invented-record-links-');
  const io = {
    ...fs,
    linkSync() {
      throw Object.assign(Error('Invented filesystem without hard links'), { code: 'EPERM' });
    },
  };
  const first = claimRecordDirectory(root, { io });
  assert.equal(first.owned, true);
  assert.deepEqual(marker(root), { format: 2, key: first.key });
  assert.deepEqual(fs.readdirSync(root), ['.record-owner.json']);
  fs.rmSync(path.join(root, '.record-owner.json'));
  let published = false;
  const exclusive = {
    ...io,
    openSync(file, flags, mode) {
      // Another runtime publishes between this runtime's listing and its exclusive create.
      if (flags === 'wx' && file.endsWith('.record-owner.json') && !published) {
        published = true;
        fs.writeFileSync(file, JSON.stringify({ format: 2, key: 'a'.repeat(64) }), { flag: 'wx' });
      }
      return fs.openSync(file, flags, mode);
    },
  };
  assert.deepEqual(claimRecordDirectory(root, { io: exclusive }), { key: 'a'.repeat(64), owned: true });
  assert.deepEqual(marker(root), { format: 2, key: 'a'.repeat(64) });
  const session = new RecordPageSession(root, { ownerKey: 'a'.repeat(64) });
  t.after(() => session.close());
  assert.equal(session.ownedDirectory, true);
  const denied = owned(t, 'invented-record-denied-');
  assert.throws(
    () =>
      claimRecordDirectory(denied, {
        io: {
          ...io,
          linkSync() {
            throw Object.assign(Error('Invented denied link'), { code: 'EIO' });
          },
        },
      }),
    /Invented denied link/,
  );
  assert.deepEqual(fs.readdirSync(denied), []);
});

test('stale temporaries of exited processes are removed, and an unmarked directory reports its ownership', async (t) => {
  const root = owned(t, 'invented-record-leftovers-');
  // No process can hold this PID: Windows PIDs are multiples of 4, and it is above every Linux and macOS PID limit.
  // The PID of a real exited child could be reused by a live process, which keeps its temporaries.
  const exited = 2_147_483_647;
  const stale = [
    `${exited}-${randomUUID()}.sort`,
    `${exited}-${randomUUID()}.lease.tmp`,
    `${exited}-${randomUUID()}.owner.tmp`,
    `${randomUUID()}.sort`,
    `${randomUUID()}-${randomUUID()}.lease.tmp`,
  ];
  const live = `${process.pid}-${randomUUID()}.sort`;
  for (const name of [...stale, live]) fs.writeFileSync(path.join(root, name), 'Invented');
  const session = new RecordPageSession(root);
  t.after(() => session.close());
  assert.equal(session.ownedDirectory, true, 'Crash leftovers no longer leave the directory unowned.');
  assert.deepEqual(fs.readdirSync(root).sort(), ['.record-owner.json', live].sort());
  for (const name of stale) fs.writeFileSync(path.join(root, name), 'Invented');
  assert.deepEqual(await collectRecordGarbage(root, []), { removed: stale.length, retained: 1 });
  assert.deepEqual(fs.readdirSync(root).sort(), ['.record-owner.json', live].sort());
  const unmarked = owned(t, 'invented-record-unmarked-');
  fs.writeFileSync(path.join(unmarked, randomUUID() + '.pages'), 'Invented');
  const reader = new RecordPageSession(unmarked);
  ownedFixture(t).add(() => reader.close());
  assert.equal(reader.ownedDirectory, false);
  assert.equal(reader.info().ownership, 'missing-owner-marker');
});

// @test-kind contract: a refused file replacement is tried again only for the answers that a Windows program's hold gives (mirage/docs/state-storage.md "Write integrity")
test('a refused replacement waits for a Windows program, also from Linux, and any other refusal is final', async (t) => {
  withoutWaits(t);
  const waits = { win32: ['EPERM', 'EACCES', 'EBUSY'], linux: ['EACCES'], darwin: [] };
  for (const [platform, waited] of Object.entries(waits))
    for (const code of ['EPERM', 'EACCES', 'EBUSY', 'ENOENT']) {
      const refusal = Object.assign(new Error(`${code}: invented refusal`), { code });
      const attempts = async (action) => {
        let made = 0;
        const answer = await waitOutSharingHold('state.json', () => action(++made), platform).catch((error) => error);
        return { made, answer };
      };
      const label = `${code} on ${platform}`;
      assert.deepEqual(await attempts(async () => 'replaced'), { made: 1, answer: 'replaced' });
      const refused = await attempts(async () => {
        throw refusal;
      });
      if (!waited.includes(code)) {
        assert.deepEqual(refused, { made: 1, answer: refusal }, label);
        continue;
      }
      const released = await attempts(async (attempt) => {
        if (attempt < 3) throw refusal;
        return 'replaced';
      });
      assert.deepEqual(released, { made: 3, answer: 'replaced' }, label);
      assert.ok(refused.made > 3 && refused.made < 100, `${label}: ${refused.made} attempts`);
      // Linux gives a missing permission the same answer, so the error stays the system's own there.
      if (platform === 'linux') assert.equal(refused.answer, refusal);
      else {
        assert.match(refused.answer.message, /^state\.json cannot be written \([A-Z]+\): another program, /);
        assert.equal(refused.answer.code, code);
        assert.equal(refused.answer.cause, refusal);
      }
    }
});
