# Local state storage

A Mirage runtime keeps its records, settings and simulator state in one state file (normally under `.paqvilo/`) and,
when a preset streams generated records, a paged record folder beside it. File bytes and note bodies live in a storage
provider instead; see [storage providers](storage-providers.md#routing).

## Formats

- A state below 1 MiB is plain JSON and is written whole with each commit.
- At or above 1 MiB the same path holds a `mirage-state-journal-v4` checkpoint followed by committed transactions. The
  file is self-contained: a copy includes the checkpoint and every committed edit. A file named `.json` may therefore
  hold a journal. Tables in [paged storage](#paged-record-storage) are references to the folder beside it.
- **A local state of an earlier version is refused; start a new one.** The number in the header of a journal and `version`
  in plain JSON name the version of the state, now 4. A start, a read, `preflight`, a copy and an import refuse any other
  with 400 `StateVersion` and leave the file as it is. To start a new state, copy the
  [`paqvilo mirage reset`](#reset-a-state) command from the message and run it in the same folder: it has the catalogue,
  site or project of that start and the state file. Or pass `--state` with another file. Make a state that you copy or start from (`seedState`)
  again with this version. There is no conversion. JSON without a
  `version`, which you wrote yourself, opens.
- A plain JSON state of 1 MiB or more becomes a journal with its first write, never by a read, `mirage status`,
  `preflight`, a copy or a failed start. The new file replaces the old one only when it is complete: a process that
  ends in between leaves the old one.
- The table definitions of an organization alone take several MiB, so the state of most projects is a journal. A created
  row then adds its own size to the file and does not rewrite it.
- `persistence: { journalThresholdBytes }` on `DataStore` or `createSimulator` changes the threshold (a non-negative
  safe integer; `0` journals every size). It is compared with the actual streamed checkpoint size.
  `persistence: { compactionIdleMs }` (default 2000) is the wait before a grown journal is
  [rewritten](#how-the-journal-stays-small).
- Findings about the current sources (`simulator.importDiagnostics`) are made again at every start and are not kept in
  the file.

Reads and checkpoint writes stream, so the document never has to fit in one JavaScript string or Buffer. The decoded
rows, running operations and requested snapshots must still fit in memory, and one scalar string is still subject to the
engine's string limit.

## Read and change state

```js
import { DataStore, readStateFile } from 'paqvilo/mirage';
const state = await readStateFile('./.paqvilo/state.json');
const simulator = await readStateFile('./.paqvilo/state.json', { sections: ['simulator'] });
const store = await new DataStore({ file: './.paqvilo/state.json' }).init();
await store.update('x_item', 'record-id', { x_name: 'Updated' }, { admin: true });
await store.compact(); // optional, during an idle period
```

- The fourth `update` argument is the identity: without `{ admin: true }` the portal table permissions of an anonymous
  visitor apply and the write can fail with 403 `PermissionDenied`.
- `readStateFile` (also exported by `paqvilo/mirage/fixtures`) reads every format. Never `JSON.parse` a state file
  yourself. A `sections` projection does not keep unselected rows, but integrity verification still reads and checksums
  every journal byte.
- `snapshot()` copies what it returns; select sections or tables when a complete copy is not needed. Use the streamed
  administration state export for a complete JSON file.
- For optimistic replacement, take `store.snapshotDigest()` and pass it as `replaceState(next, { expectedDigest })`
  (`expectedSnapshot` is still accepted). A stale digest fails with 409 `StateConflict` and applies nothing.
- To change a running runtime, use the administration API or a `DataStore` transaction in that process. Stop the runtime
  before replacing, restoring or migrating its state file.

## Copy a state

```js
import { copyState, createSimulator, stateFileHolder } from 'paqvilo/mirage';
const holder = await stateFileHolder('./baseline/state.json'); // { pid, url }, or null when nobody holds it
if (!holder) await copyState('./baseline/state.json', './run-1/state.json');
// Or copy at the start: only a stateFile that does not exist yet is made from seedState.
const simulator = await createSimulator({
  sourceDir,
  seedState: './baseline/state.json',
  stateFile: './run-2/state.json',
});
```

- A copy also keeps a live connection mode and switched-off table permissions. For a test, add
  [`localOnly` and `enforcePermissions`](../../docs/public-api.md#start-a-test-on-a-copied-state).
- `copyState(from, to)` copies every format with what belongs to the state: `<state file>.records`, and from the folder of
  the state file `blobs/` (file and note bytes), `azure-endpoints/`, `mirage-vault.key`, `cache/` and `assets/`. The copy
  holds the same keys and data as the source: protect it the same way. It leaves out what a runtime makes again or what
  describes one run: `dataverse-ca.pem`, `implicit-grant/` ([signing keys](sim-administration.md#implicit-grant-tokens)), `connector-scripts/`, `evidence/`, `traces/`, logs and discovery files.
- **Storage roots.** A [`providers.storage.<id>.root`](storage-providers.md) lies in the folder of the state file, so
  each runtime has its own. `seedState` copies the roots that the new runtime's settings name. `copyState` reads no
  settings: pass them as `copyState(from, to, { storageRoots: ['files'] })`, relative to the folder of `from`. Bytes in
  Azurite or in a pack's storage are not copied; both runtimes use them.
- **The source must be a state.** Text, an empty file, a JSON list, other JSON without a section of a state and the
  other files of a state folder are refused with 400 `StateFileInvalid`, and a missing file or a folder with 404
  `StateFileNotFound`. Nothing is created then. `seedState` checks the same.
- The source is only read. Several copies may run at once, and later writes to a copy never reach the source.
- A state that a runtime holds, or may hold, is refused with 409 `StateFileInUse`: stop that runtime first. A source that
  changes while it is copied is refused with `StateConflict`. A source with an unfinished write of
  [pack data files](data-packs.md) (`<state file>.pack-transaction.json`) is refused with `PersistenceRecoveryRequired`:
  start a Mirage on it once and stop it, then copy.
- `to` must be new, and its folder must not be the folder of `from` or hold `blobs/`, `azure-endpoints/`,
  `mirage-vault.key`, a storage root or `<to>.records` already (409 `StateFileExists`). Give each copy a folder of its
  own: the state files of one folder share these files. Files that `cache/` and `assets/` of that folder have are kept.
  Copies into one folder run one after the other.
- The copy is synced to disk, and the state file is put in place last. An interrupted copy leaves no state at `to`, and
  the next copy to `to` removes what it left. It keeps that data when another file of the folder changed since, because
  another state may use the data by now; it then answers `StateFileExists`.
- With `presetMode: 'bootstrap'` a runtime on the copy keeps the copied rows and does not apply its preset again.
- `stateFileHolder(file)` returns no token. `url` is `null` while the runtime still starts. Both values are `null` for a
  holder that does not say who it is, such as a runtime of another account. `null` instead of an object means that no
  runtime on this computer holds the file and no discovery file names one elsewhere.
- **Unknown is not free.** `{ pid: null, url: null, unknown: true }` means that Mirage could not tell: the holder did not
  answer in time, or a discovery file says that a runtime on another host, such as a container, uses the state. Treat it
  as held. A runtime on another host without a discovery file near the state cannot be seen.
- A dry run reads no state file, so it ignores `seedState`.

## Reset a state

```sh
npx --no-install paqvilo mirage reset --site sample --dry-run
npx --no-install paqvilo mirage reset --site sample
```

`mirage reset` clears the local data of one site: its records, local settings and file contents. `--dry-run` lists the
files that would go and, with `--json`, the number of records per table. It never touches the sources, nor the DATA files
of a data pack.

It keeps what was captured from the portal (page shell, stylesheets, snippet compositions, web files, assets), evidence,
traces, caches and keys, and what the reset in `/_sim/` keeps: saved scenarios, Dataverse registrations and users with
their pictures and files. A state of an earlier version keeps less, see below. Details of the cleared records (file
contents, audit details, export jobs and shared links) go with them.

`--state` names another state file. Without `--site`, `--config` or `--project` it also works in a folder without a
catalogue, for the state of a start from `--source` or from code.

- **No runtime uses the state:** the files are cleared, and the next start makes the state again from the sources and
  applies the startup preset, also with `presetMode: bootstrap`. Until that start, `<state file>.reset.json` holds what is
  kept: the note of the reset. It includes the contents of the users' files, which the next start moves to its storage.
  When the index of a storage is damaged and such a file is not found, the reset refuses and changes nothing.
- **The Power Pages runtime of the site runs:** the command resets it in place through its administration, and it keeps
  serving.
- **An earlier Paqvilo wrote the state:** this release cannot read it, so it is cleared whole. Its saved scenarios,
  Dataverse registrations and users go too, and so does its captured page shell: take it again with
  [`mirage capture-shell`](platform-resources.md#capture-the-shell). The report says so, and has `earlierState: true` with `--json`. When a
  write to pack data files was interrupted in such a state, the reset refuses with `PersistenceRecoveryRequired` and names
  the two ways out: complete the write with the version that wrote it, or check those data files and delete the files that
  the message lists.
- **A standalone runtime runs, or the holder does not answer:** the command refuses. Stop the runtime first.

It deletes only what Mirage makes beside a state: the state file, its records and the file contents of its storages.

- Links are not followed. The state behind a link, and a storage behind one, stay and are listed under `kept`.
- Files of your own in a storage folder or in the `.records` folder stay, and are listed too. `--dry-run` names a folder
  when all that it holds goes, and otherwise each file.
- A file counts as made by a storage only when its whole name is one that a storage gives, such as `tmp/put-<UUID>` or
  `tmp/index-<UUID>.json`. `tmp/index-backup.json` and an empty folder of your own stay.
- When anything but the note of an earlier reset lies at `<state file>.reset.json` (another state, a folder, a link, a file
  of your own), the reset refuses with 409 `ResetNoteTaken` before it changes anything, also for a state of an earlier
  version and with `--dry-run`. Move what is there to another name or folder, then reset. A start that finds no state file
  refuses it in the same way, since it would take it for the note. Paqvilo knows its note by how the file begins, not by
  its name.
- When the path has neither a state nor the note of an earlier reset, but files beside it look like those of a state, the
  command refuses and lists what it would have deleted. It also refuses a file that is not a state. `--dry-run` refuses in
  the same cases.
- A state does not record its site. With `--state`, check that the file is the one you mean.

Sites that share an organization share its state, so a reset of one is a reset of all of them. `--state FILE` names
another state file. When another state file lies in the same folder, whatever its name or extension, the file contents stay, because both use
them. They also stay when a file there cannot be read or is too large to check, since it may be another state. The report gives the reason.

From code: `resetState({ stateFile, storageRoots?, dryRun? })` of `paqvilo/mirage` for a closed state, and
`runtime.reset({ keepCaptures: true })` of [`connectRuntime`](../../docs/public-api.md) for a running one. Without
`keepCaptures` the page shell is reset too, as `POST /_sim/api/reset` always did.

## Write integrity

- **Checkpoints** are written to an exclusive temporary file, synced, checked for external changes and renamed into
  place. Invalid or unpersistable replacements fail before the current checkpoint is replaced.
- **Other programs**: on Windows, a virus scanner, a backup, a sync client or an editor that has the state file open can
  block a write. The write waits for about two seconds. If the file is still open then, the write fails and the request
  answers with the general error of its API (500). The message that names the file is in `/_sim/api/diagnostics`. The
  state file and the running state keep what was saved before.
- **Journal commits** append the changed rows and section members and a SHA-256 commit marker, then sync before the write
  is acknowledged.
  Restart verifies the checksums and ignores a transaction left unfinished by an interrupted write; the next locked
  commit removes that tail. A damaged committed checksum fails with `StateIntegrity`.
- **A state of another version**, earlier or newer, is refused with `StateVersion` at start, by
  `readStateFile`, `copyState` and on import. The refused file and its journal stay unchanged.
- **A file that is no state** is refused with `StateFileInvalid` by a start, `mirage preflight`, the `mirage data`
  commands, `readStateFile` and `copyState`, also when it is valid JSON such as a list or a `package.json`. The file
  stays unchanged. `{}` is an empty state.
- **A section of another shape** in a JSON state file, such as `tables` as text or table rows that are not objects, is
  refused in the same way, with the shapes that `POST /_sim/api/state/import` checks. A section may be absent or `null`
  (`personaCatalog` only absent).
- **Writers** are serialized by an exclusive sibling lock. Before writing, the store compares the file identity, byte
  length and nanosecond modification time with what it loaded (plus the change time on POSIX; Windows excludes it
  because NTFS can update it on a plain read). Any difference is a `StateConflict`, even for an equal-size edit. Two
  stale runtimes never merge their in-memory state: share one runtime between browser sessions and give independent
  scenarios separate state paths.
- **One runtime per state file.** A [shared organization](toolkit-integration.md#shared-organizations) serves several
  websites, model-driven apps and the Organization Web API in that one runtime. A runtime that persists its state (every simulation level except `dry-run`) holds its
  state file for as long as it runs, however it was started (`mirage dev`, `start`, `serve` or `createSimulator`). A
  second runtime on that file refuses to start with 409 `StateFileInUse`, naming the holder's process ID and address;
  stop that runtime or pass `--state <other file>`. The hold ends with the process, also when it is killed, so nothing
  has to be cleaned up.
  A runtime whose project file sets `stateFile` also holds the folder: a second such project with its state file in that
  folder is refused with 409 `StateFolderInUse`, because both would write the same `blobs/`, `cache/` and keys.
- **Stale locks**: each lock records its owner (process, host, toolkit version). A writer killed during a checkpoint
  leaves `<state file>.lock` and possibly `<state file>.paqvilo-<token>.tmp`; the state file keeps its last committed
  content. A lock taken on this host whose owner process has ended is reclaimed, with its unpublished temporary file, at
  the next start or write and reported as a `WRITER_LOCK_RECLAIMED` warning in `/_sim/api/diagnostics`. On Windows and
  Linux this also holds when another program has the process number of the ended owner by now, whatever account runs that
  program. On macOS such a lock stays until that program ends. It also stays on Windows when an older toolkit took it,
  and on Linux when `/proc` hides that program. A live owner is never reclaimed: writes answer 409 `StateConflict`
  (`A writer owns <state file>.lock: process <pid> on this host is still running; retry after it finishes.`). A lock
  from another host, or one without owner identity (an older toolkit's lock), is never reclaimed either; its 409 message
  names the files to delete once no runtime uses the state. Lock age plays no part.
- **Offline commands** (`mirage data generate`, `data scaffold`) refuse a state that a running Mirage uses ("Stop the
  Mirage using this state (<file>) before scaffolding data.", or the other command's operation; exit 1), and write
  through the same lock, digest and atomic-replace protocol. Temporary files and locks are removed on success or
  failure.

Known limit: the checks assume a local filesystem that reports changes. Windows cannot detect an in-place edit that
keeps the file identity and length and restores the exact modification time; the next write then overwrites it (plain
JSON) or the next reload rejects its checksum (journal). Do not edit the active state file with such tools, and keep
backups.

State, lock and record-owner files stay private under ignored `.paqvilo/`. The protocol protects local integrity; it
grants no permission to read or write a reference environment.

### What journals and what checkpoints

| Write                                                                                                           | Persistence                                        |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Core CRUD, deep inserts, associations, cascades, declarative secondary effects, native form and multistep saves | journaled row transaction with undo entries        |
| A plug-in SDK call                                                                                              | its own savepoint inside the caller's journal      |
| Background jobs, cloud flow runs, change sets and other `transact` calls with `tracked` or `isolated`           | journaled difference                               |
| A trusted handler or CLR step that actually executes, also while it waits for a service                         | journaled difference                               |
| What a failed transaction keeps (elastic rows, independent PreValidation writes, plug-in traces)                | journaled difference                               |
| A start                                                                                                         | journaled difference; nothing when nothing changed |
| Any other `transact` callback                                                                                   | journaled difference, found by a whole copy        |
| Full state replacement, presets                                                                                 | full checkpoint                                    |

An asynchronous plug-in job makes three commits: the start of the job, what the plug-in wrote, and its result. The write that
triggered it is one more. The size of the state decides what each of them writes:

- At or above 1 MiB, only the changed rows are appended. Measured with 20 jobs of a C# plug-in that creates one row: about
  2 KB for each commit, the same for a state of 1.8 MiB and of 18 MiB, and no rewrite of the file.
- Below 1 MiB, the file is plain JSON, and each commit writes all of it: 80 writes of 2 to 60 KB in the same measurement.
  Set `persistence: { journalThresholdBytes: 0 }` to append here too.

So a test of plug-ins can keep its state file.

A journaled difference compares the tables and sections the transaction took with the durable state, and writes the rows
that differ. Its size does not depend on unrelated rows. The transaction copies a table or mapping when it first takes
it, never the whole state. Only a `transact` callback without one of these options still copies the whole state first,
because it may change anything: prefer `tracked` for frequent writes. A callback with `tracked`, and a flow or connector
handler of a data pack, takes its rows from the store again in every run: a change to a row kept from an earlier run is
not rolled back and not journaled. Rows written to `store.state` outside a
transaction are not part of a difference. `store.save()` writes them, and so does `transact` with an empty callback: both
write a checkpoint.

A reset (`POST /_sim/api/reset`) and a state import are one transaction: the new rows, the Dataverse registrations and the
security rows reach readers and the state file together, in one checkpoint. One that fails, or a process killed meanwhile,
leaves the previous state.

Rows that flows, jobs or clients write while a reset runs are replaced like all others. When what the reset keeps (saved
scenarios, Dataverse registrations, users and role assignments) changes while it reads its datasets, it starts again. It
answers 409 `StateConflict` when these changed during each of three tries.

A reset builds the state that a new start makes: the imported sources, the startup preset and the
[datasets of the startup profile](data-packs.md#startup-profiles). It keeps saved scenarios, Dataverse registrations and
users, with the security roles, record filters and user mappings that enhanced authorization derived. The next request of
a visitor derives these roles again from the reset table permissions. The previous state stays in memory until the new
one is saved. Both share their text, and only the startup preset's body is made, so a reset fits the heap of the [sizing rule](runtime-performance.md#table-sizes-and-heap); a large state
needs more than for its start. A preset with a `createOwned()` factory makes its rows again, which needs room for a second
set of them; [paged records](#paged-record-storage) keep those rows out of the heap.
The solutions, workflows and other rows that the sources define are written again as well. An imported Solution goes
with its roles, profiles, masking rules, views and files. What it replaced comes back from the source.

A change in a large section (`mappings`, `dataverse`, ...) writes the members that changed. A section or member below
4 KiB is written whole, and so is one whose members were reordered. A table row that moved is written as a deletion and
an insertion.

### How the journal stays small

The transactions after a checkpoint may take as many bytes as the checkpoint, also with a lowered threshold. Only
`journalThresholdBytes: 0`, which journals a state of any size, allows at least 16 MiB. At half of that the runtime rewrites the checkpoint once no write has been requested for
`compactionIdleMs`. A write requested meanwhile ends the rewrite and runs at once; the rewrite is tried again later. A
commit that would pass the limit writes a checkpoint instead, so the file stays below twice its checkpoint size.
Until the next checkpoint the file still holds values that were replaced or deleted; `store.compact()` removes them. A
move of file bytes to a [storage provider](storage-providers.md) writes a checkpoint itself.
A rewrite that fails is reported once as a `STATE_COMPACTION_FAILED` warning in `/_sim/api/diagnostics` and is tried
again after the next write; the journal is complete either way. `store.lastCompaction` holds the duration of the last
idle rewrite and `store.compactionError` the error of the last one that failed. An embedded host awaits `store.finishWrites()` and `store.stopCompaction()` before `store.close()`.

A runtime that stops saves the writes that are still queued. One that waits for something else does not hold the stop: when
no write has ended for 5 seconds and none is being saved, the runtime reports `STATE_WRITES_UNFINISHED` and stops. That
write and those behind it are not saved, also when they end later. `store.finishWrites({ idleMs })` answers false then.

`compact()` queues an atomic checkpoint without cloning rows, whatever the size of the journal. Journaling does
not index every query and does not remove the memory cost of a complete state export. The HTTP audit ledger records
`saveMs` and `saveMode` (`journal` or `checkpoint`) for persisted writes; embedded hosts read the same values from
`DataStore.lastSave` and `onSave(timing)`.

An incremental transaction also passes the tables it wrote to the storage adapter as `save(state, { tables })`, so the
simulation adapter rehashes only those tables to decide which pack DATA files to rewrite; a full transaction passes no
set and every table is rehashed.

## Paged record storage

An owned preset can stream generated records into paged storage through its runtime context. The schema, forms,
permissions, field security, calculated columns and record APIs still come from the selected Solution definitions.

```js
createOwned({ records }) {
  function* items() {
    for (let index = 0; index < 100000; index++) {
      yield { x_itemid: inventedId(index), x_name: `Invented ${index}` };
    }
  }
  return {
    mappings: { x_item: { idColumn: 'x_itemid', nameColumn: 'x_name' } },
    tables: { x_item: records.table(items(), { primaryKey: 'x_itemid' }) },
  };
}
```

- A dataset function gets the same `records`. Rows it streams keep their table in paged storage, also when the table was an
  ordinary array before. Added rows take about their own size: one merge writes the key index once.
- The input is a synchronous iterable; each yielded row is serialized independently, so a source object can be reused.
  Schema defaults and deterministic autonumbers apply before storage. `primaryKey` builds a persistent string-key index
  with the store's GUID and text comparison; other key shapes use the ordinary query path.
- Runtime table arrays behave as ordinary mutable arrays of JSON rows. Snapshots and record results are detached
  ordinary data; a complete snapshot materializes every requested record. Presets that return ordinary arrays keep their
  existing ownership and copying.
- Pages live in `<state-file>.records`; a record page holds up to 64 KiB of JSON and every read verifies its payload
  digest. The journal references immutable page files by digest, and each runtime writes its own page file.
- The state file and its `.records` folder belong together. The folder's `.record-owner.json` holds an owner key the
  journal also records, so the pair loads together after a move or restore, and another state cannot adopt the folder. A
  missing referenced page file fails start with `StateIntegrity` and leaves the state file unchanged. Back up both, or
  use the [JSON export](#json-export).
- `DataStore.compact()` also rewrites live record versions and collects unreferenced files, protected by file leases of
  active readers. A folder with record files but no owner marker is used unowned, reported as `unverified-directory`, and
  nothing in it is collected. Close the runtime to release its handles and leases.
- Offline `data generate` and `data scaffold` keep paged input; a separate `--out` copies referenced pages into its own
  record folder. `mergeDataset()` returns ordinary detached arrays.

## JSON export

`GET /_sim/api/state/export` answers the whole state as one JSON file, and `POST /_sim/api/state/import` puts it back, also
in another runtime.

- The file carries the bytes of file and image columns, notes and email attachments (deleted ones in the recycle bin
  included) as base64, wherever they are stored. The import moves them to the storage of its runtime; without the
  Dataverse API they stay in the state file until the next start.
- It never holds password hashes or client secrets, and it leaves out what other features keep in storage: SharePoint
  documents, attachments of captured messages, and blobs of flows and Azure endpoints. [`copyState`](#copy-a-state)
  copies these too.
- A body that is already missing stays missing: the export reports `STORAGE_OBJECT_MISSING` and goes on. An import whose
  file names bodies without their bytes, such as one that a script removed, answers their number as
  `missingObjects`.
- An import without `tables`, such as `{}`, or with a section of another shape is refused with 400 `InvalidRequest`, and
  the state stays as it was. An export of an earlier release is refused with `StateVersion`. Every other section may be missing: it starts empty,
  and the organization registers its applications, users and roles again. A state file without them starts the same way.
- An import takes at most 256 MiB, and base64 adds a third to the bytes. A larger export reports `STATE_EXPORT_TOO_LARGE`;
  copy that state with `copyState` instead. A single file above 192 MiB is never in the export: it stays a key, with the
  same diagnostic for that file.

## Volume check

```sh
paqvilo mirage verify-storage --json
```

It uses a disposable directory (about 2 GiB free memory and 1 GiB temporary disk) and never touches a project's state:
it saves and reloads 600,000 synthetic rows with 1 KiB payloads, checks digest and restart consistency, runs single-row
updates, Web API PATCHes against 300,000 rows, concurrent HTTP clients and a native form save with their time limits,
checks the audit `saveMode` and verifies external-conflict detection. Run it on the filesystem that holds your local
states. From a source checkout, `node --expose-gc --max-old-space-size=4096 mirage/test-volume/state-storage.mjs` runs
the same check without the time limits.
