// @test-kind contract: state storage keeps the exact NTFS timestamp boundary that a .NET writer produces, and detects the edit it makes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { DataStore } from '../lib/data.mjs';
import { stateFileSignature } from '../lib/state-storage.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { HOLDS_ON_WINDOWS, holdFile, withoutWaits } from './support/held-file.mjs';

// hang guard only: a blocked synchronous child cannot be ended by the test runner
const CLI_HANG_GUARD_MS = 170_000;

// .NET retains NTFS's 100 ns timestamp precision; fs.utimes(Date) would round
// the timestamp and test an ordinary detectable edit instead of this boundary.
const preserveTimestampEdit = `
$ErrorActionPreference = 'Stop'
$taskPath = $env:PAQ_STORAGE_FIXTURE
$taskTimestamp = [IO.File]::GetLastWriteTimeUtc($taskPath)
$taskBytes = [IO.File]::ReadAllBytes($taskPath)
$taskOffset = [Text.Encoding]::UTF8.GetString($taskBytes).LastIndexOf('"step"', [StringComparison]::Ordinal)
if ($taskOffset -lt 0) { throw 'Fixture marker not found' }
$taskReplacement = [Text.Encoding]::UTF8.GetBytes('"evil"')
$taskHandle = [IO.File]::Open($taskPath, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)
try { $taskHandle.Position = $taskOffset; $taskHandle.Write($taskReplacement, 0, $taskReplacement.Length); $taskHandle.Flush($true) }
finally { $taskHandle.Dispose() }
[IO.File]::SetLastWriteTimeUtc($taskPath, $taskTimestamp)
`;

// POSIX keeps the change timestamp in the signature, so the same in-place edit with an exactly restored
// modification time (touch -r copies nanoseconds) is a StateConflict before any write.
for (const journal of [false, true])
  test(
    `POSIX change time detects a metadata-preserving in-place edit (${journal ? 'journal' : 'JSON'})`,
    {
      skip: process.platform === 'win32' ? 'Windows excludes ChangeTime; covered by the Windows boundary test' : false,
    },
    async (t) => {
      const root = await makeTemporaryDirectory(join(tmpdir(), 'paqvilo-posix-state-'));
      t.after(() => fs.rm(root, { recursive: true, force: true }));
      const file = join(root, 'state.json'),
        reference = join(root, 'timestamps'),
        persistence = { journalThresholdBytes: journal ? 0 : Number.MAX_SAFE_INTEGER };
      const store = await new DataStore({
        file,
        persistence,
        state: {
          settings: { permissionMode: 'permissive' },
          mappings: { item: { idColumn: 'itemid', entitySet: 'items' } },
          tables: { item: [{ itemid: 'one', name: 'seed' }] },
        },
      }).init();
      await store.update('items', 'one', { name: 'step' });
      const touch = (...args) => {
        const result = spawnSync('touch', args, { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr || result.error?.message);
      };
      await fs.writeFile(reference, '');
      touch('-r', file, reference);
      // Every read, stat and write goes through one descriptor, so the edited file is the one that was inspected.
      const handle = await fs.open(file, 'r+');
      let before, after;
      try {
        before = await handle.stat({ bigint: true });
        // Linux stamps ctime from a coarse clock (one tick can be 10 ms): an edit in the tick of the last save would
        // keep ctime and test nothing. Rewrite the reference until its ctime passes the state file's.
        const marker = await fs.open(reference, 'r');
        try {
          while ((await marker.stat({ bigint: true })).ctimeNs <= before.ctimeNs) touch('-r', file, reference);
        } finally {
          await marker.close();
        }
        const text = await handle.readFile('utf8'),
          offset = Buffer.byteLength(text.slice(0, text.lastIndexOf('"step"')));
        await handle.write(Buffer.from('"evil"'), 0, 6, offset);
        touch('-r', reference, file);
        after = await handle.stat({ bigint: true });
        assert.deepEqual(
          [after.ino, after.size, after.mtimeNs],
          [before.ino, before.size, before.mtimeNs],
          'the edit must preserve identity, size and the exact modification time',
        );
        assert.notEqual(stateFileSignature(after), stateFileSignature(before));
        await assert.rejects(store.update('items', 'one', { note: 'refused' }), { code: 'StateConflict' });
        // The refused update left the edited bytes in place: the inspected file is still linked (not replaced by a
        // rename) and still holds the edit.
        const kept = Buffer.alloc(Number(after.size));
        await handle.read(kept, 0, kept.length, 0);
        assert.ok((await handle.stat()).nlink > 0, 'the edited file must not have been replaced');
        assert.ok(kept.toString('utf8').includes('"evil"'));
      } finally {
        await handle.close();
      }
    },
  );

for (const journal of [false, true])
  test(
    `Windows metadata-preserving edits match the documented ${journal ? 'journal checksum' : 'JSON replacement'} boundary`,
    { skip: process.platform !== 'win32' },
    async (t) => {
      const root = await makeTemporaryDirectory(join(tmpdir(), 'paqvilo-windows-state-'));
      t.after(() => fs.rm(root, { recursive: true, force: true }));
      const file = join(root, 'state.json'),
        persistence = { journalThresholdBytes: journal ? 0 : Number.MAX_SAFE_INTEGER };
      const store = await new DataStore({
        file,
        persistence,
        state: {
          settings: { permissionMode: 'permissive' },
          mappings: { item: { idColumn: 'itemid', entitySet: 'items' } },
          tables: { item: [{ itemid: 'one', name: 'seed' }] },
        },
      }).init();
      await fs.readFile(file);
      await fs.copyFile(file, join(root, 'backup.json'));
      await store.update('items', 'one', { name: 'step' });
      const before = stateFileSignature(await fs.stat(file, { bigint: true }));
      const edited = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(preserveTimestampEdit, 'utf16le').toString('base64'),
        ],
        {
          env: { ...process.env, PAQ_STORAGE_FIXTURE: file },
          encoding: 'utf8',
          windowsHide: true,
          timeout: CLI_HANG_GUARD_MS,
        },
      );
      assert.equal(edited.status, 0, edited.stderr || edited.error?.message);
      assert.equal(
        stateFileSignature(await fs.stat(file, { bigint: true })),
        before,
        'the edit must preserve every checked metadata field',
      );
      assert.ok((await fs.readFile(file, 'utf8')).includes('"evil"'));
      await store.update('items', 'one', { note: 'acknowledged' });
      if (journal) await assert.rejects(new DataStore({ file, persistence }).init(), { code: 'StateIntegrity' });
      else {
        const reloaded = await new DataStore({ file, persistence }).init();
        assert.equal(reloaded.state.tables.item[0].name, 'step');
        assert.equal(reloaded.state.tables.item[0].note, 'acknowledged');
      }
    },
  );

/** A store whose state file, in either format, holds the row `one`; `kept` reads the row ids back from the file. */
async function savedStore(t, journal) {
  const mappings = { item: { idColumn: 'itemid', entitySet: 'items' } };
  const persistence = journal ? { journalThresholdBytes: 0 } : undefined;
  const root = await makeTemporaryDirectory(join(tmpdir(), 'paqvilo-held-state-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = join(root, 'state.json');
  const open = (state) => new DataStore({ file, persistence, state }).init();
  const store = await open({ mappings, tables: { item: [] }, settings: { permissionMode: 'permissive' } });
  await store.create('item', { itemid: 'one' });
  const kept = async () => (await open()).tableRows('item').map((row) => row.itemid);
  return { root, file, store, kept };
}

for (const [journal, hold] of [
  [false, { operation: 'rename', code: 'EPERM' }],
  [true, { operation: 'open', code: 'EBUSY' }],
]) {
  const format = journal ? 'journal' : 'JSON';
  // @test-kind contract: a write waits for another program that has the state file open for a moment instead of failing the request (mirage/docs/state-storage.md "Write integrity")
  test(
    `a write waits for a program that has the ${format} state file open for a moment`,
    HOLDS_ON_WINDOWS,
    async (t) => {
      const { root, file, store, kept } = await savedStore(t, journal);
      const held = holdFile(t, file, hold);
      await store.create('item', { itemid: 'two' });
      assert.equal(held.refusals, 2);
      assert.equal(store.lastSave.mode, journal ? 'journal' : 'checkpoint');
      assert.deepEqual(await kept(), ['one', 'two']);
      assert.deepEqual(await fs.readdir(root), ['state.json']);
    },
  );

  // @test-kind contract: a refusal that does not end fails the write and keeps the last saved state; on Windows, after a wait, with a message that names the file (mirage/docs/state-storage.md "Write integrity")
  test(`a ${format} state file that stays refused fails the write and keeps the saved state`, async (t) => {
    const { root, file, store, kept } = await savedStore(t, journal);
    const before = await fs.readFile(file),
      waits = process.platform === 'win32';
    withoutWaits(t);
    const held = holdFile(t, file, { ...hold, times: Infinity });
    await assert.rejects(store.create('item', { itemid: 'two' }), (error) => {
      assert.equal(error.code, hold.code);
      assert.equal(error.persistenceFailure, true);
      const expected = waits ? `${file} cannot be written (${hold.code}): another program` : `${hold.code}: `;
      assert.ok(error.message.startsWith(expected), error.message);
      return true;
    });
    assert.ok(waits ? held.refusals > 2 && held.refusals < 100 : held.refusals === 1, `${held.refusals} attempts`);
    assert.deepEqual(
      store.tableRows('item').map((row) => row.itemid),
      ['one'],
    );
    assert.deepEqual(await fs.readFile(file), before);
    assert.deepEqual(await kept(), ['one']);
    assert.deepEqual(await fs.readdir(root), ['state.json']);
  });

  // @test-kind contract: the wait never overwrites an edit made while the file was held (mirage/docs/state-storage.md "Write integrity")
  test(`an edit made while the ${format} state file is held is a conflict and stays`, HOLDS_ON_WINDOWS, async (t) => {
    const { file, store } = await savedStore(t, journal);
    const edited = Buffer.concat([await fs.readFile(file), Buffer.from('\n')]);
    const held = holdFile(t, file, { ...hold, times: 1, onRefusal: () => fs.writeFile(file, edited) });
    await assert.rejects(store.create('item', { itemid: 'two' }), { status: 409, code: 'StateConflict' });
    assert.equal(held.refusals, 1);
    assert.deepEqual(await fs.readFile(file), edited);
  });
}

// @test-kind contract: a real open handle refuses the replacement on Windows, and the write lands once it is closed (mirage/docs/state-storage.md "Write integrity")
test('Windows: a write lands once the reader of the state file has closed it', HOLDS_ON_WINDOWS, async (t) => {
  const { file, store, kept } = await savedStore(t, false);
  const reader = await fs.open(file, 'r'),
    rename = fs.rename;
  let refused = null;
  const replaced = t.mock.method(fs, 'rename', async (...args) => {
    try {
      return await rename(...args);
    } catch (error) {
      refused ??= error.code;
      await reader.close().catch(() => {});
      throw error;
    }
  });
  syncBuiltinESMExports();
  t.after(() => {
    replaced.mock.restore();
    syncBuiltinESMExports();
  });
  await store.create('item', { itemid: 'two' });
  assert.equal(refused, 'EPERM', 'the open reader refused the first replacement');
  assert.deepEqual(await kept(), ['one', 'two']);
});
