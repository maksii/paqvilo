# Runtime loading and responsiveness

How Mirage starts, what it reuses between restarts, how to measure startup and catalogue latency on your machine, and
which store indexes keep large writes linear. State file formats and persistence costs are in
[state storage](state-storage.md).

## Startup

- **One composition transaction.** The organization installs its registrations, security and platform extensions in one
  private transaction before its listener opens. A failed installation rolls back and closes what it installed. An
  unchanged, insert-only bootstrap writes no checkpoint.
- **Bootstrap presets.** With `--preset-mode bootstrap` (`presetMode: 'bootstrap'`) a preset applies only when the
  state file does not exist yet, so restarts keep local records. The default, `always`, reapplies it on every start;
  with a [startup profile](data-packs.md#startup-profiles) the default is `bootstrap`. `status.startupPreset` reports
  the preset, mode and whether it applied.
- **State restore.** The portal host restores the state file once and checks its identity before adopting it.
- **Solution reuse.** A site-bound context keeps its Solution scan and schema inputs; a runtime checks file stamps,
  roots, layer order and locale before reusing them, and changed portal content invalidates the portal import.
- **Render sources.** Startup prepares portal records for the default language and language-independent reads.
  Rendering locates Solution sources for the components it uses. The first full source listing or page inspection
  still resolves the complete inventory. Opening a source checks its current contents against the recorded revision.
- **Source watching.** On Windows, watching uses one recursive OS notification per distinct root, filtered to the
  watched sources and debounced until files settle; each folder above a root is also watched (without subfolders) to
  notice a replaced root. Other platforms use chokidar and compare the identity of each root once a second, for a
  root that is a link also where it leads: point it elsewhere, and the new target is loaded and watched. On macOS a
  source that is a symbolic link, and a linked folder or file inside a source, is watched by its real path with one watch,
  so a stop takes no longer than without links. Changes are still reported with the path as you configured it.
  When such a link inside a source has no target yet, macOS notices the target within a second. Other systems
  notice it at the next comparison (see below) or reload. The
  `watcher` timing below names the backend. An operating system can lose a file event: macOS does when any watch of
  the process opens or closes in the milliseconds around a save. So the names, sizes and times of the watched files
  are compared once shortly after the watcher started or was replaced, after another watch opened or closed (macOS),
  after a burst of events (a branch switch or a build, not a single save), after a folder was removed, and after a
  notice that does not name a file (a full event buffer on Windows, for example) or an error of the watcher; a change
  found that way reloads like any other. On the Power Pages host such a notice or error is also followed by a full
  reload. A link in a source that leads elsewhere, or that is new, is followed from then on, also when its event was
  lost. When the system refuses to read a folder or a file, another comparison follows once. For 15,000 files a
  comparison takes about 0.3 s of processor time beside the requests. Nothing is compared while nothing happens. Keep
  source roots out of folders other programs write to constantly (such as the temporary folder), or start with
  `--no-watch` (`watch: false`).

On the Power Pages host, `status.bootstrap.timings` of `GET /_sim/api/state` (also `simulator.state()`) reports source
and cache, state restore and composition, preset and organization costs, state-file size and format, and memory
snapshots. `startupMs` and `listenerMs` cover the runtime call through listener and watcher setup; the portal's
`sourceBootstrapMs` covers the earlier source and state composition. `profilePinMs`, `statePreloadMs` and
`stateRestoreMs` overlap configuration time: do not add them up.

An embedding caller can pass `onStartup({ phase, elapsedMs })` to observe phase starts and `listener-ready`; the
observer is not awaited and its errors do not fail startup. `createMirageContext({ onStartup })` also reports
`context-configuration`, Solution import and portal preparation, and bound runtimes inherit the observer. Module loading
happens before any event, so measure a cold `import('paqvilo/mirage')` separately. `createSimulator()` and
`mirage serve` have no start-up deadline; supervise the process when you need one. `mirage start` and `dev` have one
([`startupTimeout`](../../docs/configuration.md#start-commands-and-limits)). A listening runtime does not mean the
browser has loaded the application.

## Table sizes and heap

`status.bootstrap.tableSizes` of both hosts reports what the runtime held when it became ready: `rows`,
`approximateBytes` (the rows as JSON), `inMemoryBytes` (the same without paged tables), `tableCount` and the 20
`largest` tables. `mirage bootstrap-report` prints the ten largest tables, and `--json` lists every table with rows
under `tableSizes.tables`. The report reads the state file `serve` uses for the same selection, or the one named by
`--state FILE`; without a file it describes the rows a first start creates, before data packs add theirs
(`source: "bootstrap"`). Tables over 100 rows are sampled, so bytes are estimates. A paged table is counted from its
stored description and its rows are not loaded; its bytes are its share of the compressed page files (`compressed: true`).

Rows of ordinary tables live in the heap; the rows of paged tables stay in their page files. Size the heap from
`inMemoryBytes`:

```text
heap limit in MB = 512 + 4 x inMemoryBytes in MB
```

A runtime that has just started needs less: about 75 MB, plus 0.9 to 1.3 times `inMemoryBytes` in a measurement with 30
generated tables of 27 columns and 126,000 to 252,000 rows. Solutions add their metadata: with 30 layers, 540 tables,
5,250 forms and views and 2,200 workflows, `inMemoryBytes` was 173 MB, the heap 445 to 480 MB after a start and up to
820 MB during a reset; with 435,000 rows instead of 126,000 it was 890 MB and 1,820 MB. The factor of four leaves room for
query indexes, private copies of a transaction and tables with many short values. Node's own default is usually about
4 GB, so the rule matters above roughly 900 MB of in-memory rows, on a machine with little memory, or when several
runtimes share one process.

The size covers a start, jobs with waiting flow runs, the startup preset applied again and a reset. In a measurement
with 401,000 rows in 30 generated tables of 27 columns, `inMemoryBytes` was 282 MB, so the rule gives 1,640 MB. The pack
joined nearly all text in code, with template strings:

| Startup preset                                          | After the start | After three changesets | After the reset | Largest heap after a full collection | Enough for all steps |
| ------------------------------------------------------- | --------------: | ---------------------: | --------------: | -----------------------------------: | -------------------: |
| `load()`                                                |          617 MB |                 977 MB |          627 MB |                             1,462 MB |             1,640 MB |
| `createOwned()` with arrays                             |          522 MB |                 535 MB |          532 MB |                             1,648 MB |             1,700 MB |
| `createOwned()` with `records.table()` and `primaryKey` |           79 MB |                  90 MB |           93 MB |                               108 MB |               524 MB |

Text that code joined takes several times its size until the runtime gets the rows, which then keeps the plain text only.
A `createOwned()` that returns arrays is therefore largest when the preset is applied again or reset: the new rows are
built while the running state stays, since a failed reset returns to it. If nearly all its text is joined, use
512 + 5 x `inMemoryBytes`. For a large generated preset, stream the rows through
[`records.table()`](state-storage.md#paged-record-storage) with a `primaryKey` instead: they never add up in memory.
A preset with `load()` stays in memory beside the state.

The runtime holds one version of each table: the newest. A flow run that waits for a time or an approval, a timer, a
plug-in host or a connection that began inside a transaction keeps no earlier version. Used heap after a garbage
collection therefore stays level during a long session, however many flow runs wait. If it grows with every job, report it.

A [persona copy](persona-catalog.md#isolated-contexts-and-scenarios) runs in the process of the runtime that opened it.
It holds rows, settings and sources of its own, but the text it has in common with that runtime is in memory once. In a
measurement with a state file of 140 MB, 50,000 rows with up to 100 optional columns, the heap was 534 MB after the start
and grew by about 45 MB with each copy. The Solutions come on top, since each copy reads them for itself: with 500
tables, 80 MB of Solution files and a state file of 250 MB a copy took 180 MB. The rule above therefore covers a few copies too, unless the Solutions are large.

- Set `mirage.nodeHeapMb` in the catalogue or project, or pass `--node-heap MB` to `mirage start`, `dev` or `serve`
  ([start commands and limits](../../docs/configuration.md#start-commands-and-limits)).
- A runtime embedded with `createSimulator()` shares the heap of its process: start that process with
  `NODE_OPTIONS=--max-old-space-size=MB`.

## Activity and source inspection

A rendered template lookup uses the portal index directly. An unresolved Solution reference can still require the
full inventory. Within one source lookup or index build, Mirage groups references to the same physical file, checks
its contents and releases that snapshot before reading the next file. A new request checks the file again. Locations
at the beginning of a file need no line index. Other offsets use checkpoints 256 UTF-16 code units apart.

Audit and trace text is redacted before truncation. A bounded message or an extracted URL field can share storage
with a much longer input string. Mirage copies truncated text, extracted entity names and ordinary URL parameter
values so retained entries can release the discarded input.

## Page rendering and visitor counts

A render reads web roles and page access rules once for its visitor and decides each page once, so navigation costs the
same with few or many source records. An `include` finds its web template by name in one lookup. Both follow the loaded
portal: a reload, an override, or another visitor or role decides the next request.

The administration state counts the rows each table shows the session's visitor. Mirage keeps the counts until the data,
the grants, the visitor or the loaded portal changes. A Custom Access grant can compare with the current time, so with
one every state request counts again.

## Filtering many rows

The Dataverse Web API reuses each table’s relationship metadata when it checks an OData query and again when it
evaluates the filter. A lookup such as `$filter=code eq 'A' or code eq 'B'` on a text column compares each visible
value with a set of codes. The same text comparison applies to `Microsoft.Dynamics.CRM.In` and FetchXML `in`.
These filters can still scan the whole table, even with `$top`. If large reads delay other requests, see
[reads on more than one thread](dataverse-api.md#reads-on-more-than-one-thread) for the memory cost and limits
of parallel reads.

## Wide tables

Without `$select` a Dataverse Web API read answers every column, so its time follows the number of rows times the number
of columns. The columns that never appear in an answer are looked up once for each page, and each row is searched and
ordered in one pass. Name the columns you need with `$select`: a few columns of a 300-column table take a small part of
the time.

## Row writes and the size of the organization

A row write costs the same in an organization with few or many tables, views, forms, flows and plug-in steps that it has
nothing to do with. What Mirage derives from the definitions is built once and kept until a commit may have changed one:

- the metadata of the Solutions with the imported and edited forms, views and apps on top;
- the columns of a table that a write or a flow's Dataverse action reads;
- the catalogue of operations, with the flows and the registered plug-in steps;
- the flows with a row trigger, by the table and the operation that start them;
- the business rules of each table.

A commit that changed only rows of custom tables, rows of a few standard tables of business data (accounts, contacts,
activities and notes, for example) or records of runs keeps all of them. Every other commit, a reset, an import, a reload and
a change under `/_sim/` have them built again at the next use. A transaction that changes a definition reads its own change,
and a rollback leaves nothing of it behind.

For its rollback a transaction copies only what it reaches: a table, a mapping, one member of the imported or simulated
state, one flow run, one file or one audit entry. Everything else is shared with the state it began on, however large it
is: security diagnostics, table permissions, plug-in rules, managed layers, the history of other runs. With a state file,
a commit compares and writes only what the transaction took.

A written row asks only the flows whose trigger names its table and its operation, so flows for other tables cost it nothing. A
flow whose trigger names an unknown table is the exception: it is asked about every row, and reports the table.

Small parts still grow: every plug-in rule is asked whether a written row starts it, a commit resolves the table names that
the row triggers state, a transaction goes over the names of the tables, mappings and runs, a table that is written is copied
with all its rows unless its records are paged, and once a form, a view or another source component was edited locally, each
write goes over the list of source components. The first write after a definition changed also pays for the rebuild, which
follows the size of the organization. So do writes in a transaction of their own copy: a `$batch` change set, and writes while
a plug-in step or a flow waits.

## Model-driven catalogue

The model-driven shell requests `/_apps/api/index` (apps, navigation, table identities), then
`/_apps/api/metadata/<logical-name>` for the selected table; forms, views, fields and relationships travel only for that
table and requested lookup or subgrid targets. The complete catalogue at `/_apps/api` streams one table at a time and is
gzip-compressed when accepted (`gzip;q=0` disables it); read it incrementally for Solutions with thousands of tables.
API-only runtimes build no catalogue.

- Grids keep the native 5,000-record count limit for saved views and FetchXML (`5000+`); paging continues past it.
- Staff grants and field security are evaluated per request. The index of users, teams, roles and their privileges is
  kept between requests until one of its tables changes, so a change applies to the next request. Within one read,
  imported metadata is resolved once per table until a read plug-in that may write takes its rollback snapshot.
- Catalogue construction yields between tables after about 8 ms of work, so status requests stay responsive;
  disconnecting stops the remaining work.

## Measure on your machine

The probe generates invented Solutions and records, starts runtimes on loopback and never contacts a portal. Run it from
a toolkit checkout:

```sh
node scripts/runtime-performance.mjs --help        # options and exit codes
node scripts/runtime-performance.mjs               # portal host, 16/32/64 tables, 10,000 records
node scripts/runtime-performance.mjs --standalone  # the same without a portal
node scripts/runtime-performance.mjs --quick       # one 16-table, 1,000-record case
node scripts/runtime-performance.mjs --large       # 256 tables x 40 forms (10,498 XML files), 20,000 records
node scripts/runtime-performance.mjs --large --standalone
node scripts/runtime-performance.mjs --tables 64 --forms-per-table 40 --records 10000 --startup-budget 60000 --restart-budget 45000 --journal-budget 60000 --catalogue-budget 30000 --heartbeat-budget 1500 --data-budget 1500
```

For a separate status latency comparison, use `node scripts/runtime-performance.mjs --responsiveness`.
It runs the model-driven server in a separate process with a 512 MiB heap and prints JSON for 16, 32 and 64 tables.
The client measures status latency during the catalogue read and again when idle. Use `--tables 16` for one scale.

Each standard benchmark case runs a fresh state, an unchanged restart and a restart after the journal grew. It measures startup, cold and
warm catalogue reads under concurrent status heartbeats, the first grid and record reads, state bytes and process
memory, and checks that a journal edit survives the restart.

| Option               | Default (ms) | Bounds                             |
| -------------------- | ------------ | ---------------------------------- |
| `--startup-budget`   | 30000        | a fresh start                      |
| `--restart-budget`   | 30000        | the unchanged restart              |
| `--journal-budget`   | 30000        | the restart after the journal grew |
| `--catalogue-budget` | 30000        | each catalogue response            |
| `--heartbeat-budget` | 1000         | each status heartbeat              |
| `--data-budget`      | heartbeat    | the first grid and record reads    |

`--tables` takes a comma-separated scale series; vary `--forms-per-table` with fixed records to isolate metadata growth,
and `--records` with fixed tables to isolate data growth. The default matrix aborts a request at its budget and stops at
the first miss with one line on standard error, such as `Stopped: startup exceeded declared 30000 ms budget.`, and no
report; `--large` measures every request to its end, records misses under `findings`, prints the full report and exits
nonzero when there are any. The report is JSON on standard output; progress events go to standard error. Exit codes: `0` every budget met, `1` a budget missed, `2` an
invalid invocation (the message names the option). The budgets are declared for these invented fixtures, not guarantees
for any export or machine: set them for your selected sources and target machine before comparing runs. All cases share
one process, so caches are warm after the first and peak RSS is cumulative. No API response proves the visible
application is usable: measure browser sign-in, first usable controls and refresh separately.

The ordinary test suite checks invariants, never elapsed time: a single state restore, bounded metadata payloads,
cooperative response ordering, cancellation and linear id reads when input doubles.

## Large writes and paging

The record store keeps primary-key, alternate-key and per-table revision indexes on its write path, so single-record
reads, multiple-record creates and upserts, cascades and security reads stay linear in row count; an index that cannot
prove its answer falls back to a scan. An `UpsertMultiple` of 32 or more targets looks its keys up in an index when all
of them name the same single text key and neither the keys nor the stored values hold a letter outside ASCII. It scans
the table once per target for any other key, and where that costs less than checking the stored rows: a batch with fewer
targets than the rows have columns. Paging behaviour you can observe:

- **Web API paging.** For small first pages and keyset continuations over standard tables, Mirage scans the
  candidates once for sorting. Ordered runs need one page of keys. Unsorted candidates are reduced to the best
  page whenever the buffer exceeds two pages. A page continuing from a cookie this runtime issued resumes after the previous page's last
  `$orderby` tuple and primary key, so a deleted or filtered-out cursor row skips nothing and an inserted row does not
  repeat; `@odata.nextLink` keeps its shape. Secured columns never travel in the cookie: such pages, orders over
  navigation paths, multi-select choices, untyped columns, polymorphic lookups and lookups whose target is gone resume
  after the cursor row by id, or by offset when it is gone; nested expansion cookies use the offset.
- **FetchXML paging cookies** carry the last row's order values and primary key (a null sorts first ascending; an empty
  text, which Dataverse never stores, is marked `lastempty`, also in Web API cookies). Orders on lookup, choice, state
  and status columns sort by label. The Dataverse Web API's cookie carries it, so the next page resumes after it, also
  when the cursor row is gone. There a join that returns the cursor's primary key on several rows skips the rest of
  them, as recorded. Other cookies, such as Liquid's, do not carry the label, and a join can repeat the primary key
  there too: those pages resume at their offset, so a cursor row deleted between pages shifts the next page by one.
- **FetchXML joins.** When root ordering determines the result, a final unfiltered leaf join can stop materializing
  rows once the page and required counts are covered. The join limit still accounts for the full matching group.
- **Computed columns** (calculated and formula) evaluate lazily once per row per query. A query whose text names no
  computed column of a table reads its rows as stored; one that names a column, returns every column or cannot be judged
  from its text reads a copy of each row.

Known cost: a table is an ordered array, so deleting k rows from a table of n rows moves up to k·n references (one
native block move per row), and a single-record Web API GET reads the table once in the response formatter.

### Write-volume gate

`node --test mirage/test-volume/write-volume.test.mjs` runs after the ordinary suite in every Mirage unit lane. It runs
CreateMultiple, UpsertMultiple by alternate key, single-record reads, paging with an insert before the cursor, cascade
deletes and a shared-record read at N = 2,500 and 2N = 5,000 rows, and asserts counted work (store scans and index
lookups, array elements visited, elements moved in place), never time: work at 2N may be at most twice the work at N
plus 1,000, and a single-record read must do the same work at both sizes.
