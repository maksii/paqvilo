# Release notes

## 1.0.1

This release adds [Scenes](../mirage/docs/scenes.md) and fixes issues in 1.0.0. If you are moving from 0.9.x,
read [Upgrading](#upgrading) first.

### Before the first start with 1.0.1

- **A running Mirage that an earlier version or build started:** stop it with `paqvilo mirage stop` before you start the
  new one. A start does not reuse a runtime whose record has no settings.
- **A local state of an earlier version** is refused with `StateVersion`. There is no conversion. Run the
  `paqvilo mirage reset` command that the message names, or pass `--state` with another file. The reset clears the whole
  state, with its captured shell, saved scenarios, Dataverse registrations and users. Make a state for `seedState` or `copyState` and a
  state export again with this release.
- **38 `observed` settings are removed**, and a configuration that still states one is refused. The message names each
  line: delete it. The list is under [Settings that were removed](configuration.md#settings-that-were-removed).
  `webApiWriteResponse: local` and `contactScopeUnboundCreate: contact-required` are refused too. Correct scripts,
  templates and server logic that relied on a former answer.
- **The key `catalogue` of a Mirage project file** is refused. Rename it to `extends` and keep its value.
- **Datasets** are checked in full when they are applied. `DATASET_SCHEMA_VIOLATION` stops the start and names the rows:
  correct them.
- **A saved schema field index** of an earlier version makes `schemaViolations()` throw. Build it again with
  `schemaFieldIndex()` or `fieldIndexFromMappings()`.
- **Table permissions on a site with enhanced authorization** that give a generated role one privilege at two depths stop
  the start with `SecuritySeedIdentityConflict`. Correct the table permission or the schema name of the table.
- **A column security profile** with two permission IDs and different rights for one column is refused with
  `SecuritySeedIdentityConflict`. The message names the profile, the column and both IDs: correct the profile file.
- **A page script that reads the form's ID from `data-form-layout`** on a Bootstrap 3 page gets the empty GUID. Read the ID
  from the `id` of the form's wrapper.
- **Bootstrap 3 markup on a Bootstrap 5 site:** Mirage ignores `data-toggle`, `data-dismiss` and `data-target`, and
  `$(element).modal()` without a command does not show the modal, as online. Use the `data-bs-*` attributes and
  `modal('show')`.
- **The option `allowQuickViewReloads`** of acceptance flows and `observeContext` is refused. Delete it.
- **Captures** that a prerelease build of 1.0.1 took with `capture-configuration` or `capture-data` are refused. Take
  them again.

### Dataverse and data packs

- **A local state of an earlier version is refused; start a new one.** There is no conversion. The message names the exact `paqvilo mirage reset` command that clears the state, with its catalogue, site or project. For a state that you copy or start from (`seedState`), it says to make it again with this release. The reset clears such a state whole, with its captured shell, saved scenarios, Dataverse registrations and users. Exports and reset notes of earlier versions are refused too.
- After the update, stop a Mirage that an earlier version started before you start the new one. Its saved state is refused, so start a new state.
- **Changed:** a dataset is checked in full when it is applied, as `schemaViolations()` checks fixtures: also value types, decimals, ranges, lookup shape and status reasons. A pack with such rows no longer starts; `DATASET_SCHEMA_VIOLATION` names the rows. What to do: correct them.
- **Changed:** a saved schema field index has a `version`, and `schemaViolations()` refuses one of another version. What to do: build it again with `schemaFieldIndex()` or `fieldIndexFromMappings()`.
- A dataset row whose lookup names a wrong table in `logicalName` is refused with `DATASET_SCHEMA_VIOLATION`, as
  with `logical_name`. Name one of the column's tables in the row.
- A data pack whose `sdkmessage` or `sdkmessageprocessingstep` row names a message id of an earlier Mirage version is refused with `SdkMessageIdReplaced`. The error names the id to use.
- New error `DATASET_KEY_CONFLICT`: two sources state different primary keys for a table, or stored rows lack the stated key. The message names both. State the key where the rows come from and start with a new state, or refresh the dataset.
- Changed: two sources (Solution, dataset, captured file, preset) that state different entity sets for a table are refused with the new code `DATASET_ENTITY_SET_CONFLICT`, which names both. Before, the first one stayed. Correct `mappings.<table>.entitySet` in the wrong one.
- Changed: a Solution that states another primary key or entity set than a preset or the project gave the kept state is refused with `DATASET_KEY_CONFLICT` or `DATASET_ENTITY_SET_CONFLICT`. Before, one of the two was used silently. Correct the wrong one; when it is the mapping in the state, start with a new state.
- Changed: `mirage data scaffold` refuses a state whose primary key for a table differs from that of the rows it would add (`DATASET_KEY_CONFLICT`). Before, it stored rows without the key. Make a state again if you scaffolded it after a start with such a dataset.
- A dataset value that is a JavaScript `Date` object is refused with a message that says so.
- **Changed:** a state that was made without the rules of its startup preset gets the warning `PACK_RULES_NOT_INSTALLED`; `--refresh-rules` installs them. Rules are no longer adopted because they look equal.
- **Removed:** `incomplete: true` in the answer of a dataset refresh. Slices that `mergeDataset()` merged with a `sliceId` have a complete record now and are refreshed like those of a start.
- **Changed:** `provenance.dataPacks[packId]` no longer has a copy of the first dataset of a pack. Read `provenance.datasetSliceDetails[sliceId]`.
- `state.dataverse.sourceSolutionComponents.baseline` is frozen: code that writes to it gets a TypeError.
- **Changed:** a kept state has the rows of a new state with the same startup profile. When you add, move, refresh or take back a dataset, the order of the datasets in the profile decides which one wins, no longer the order in which they were applied. What you changed yourself in other columns stays.
- **Changed:** the same order decides when several datasets have a rule, table permission, persona or other catalogue entry with the same ID. When the first of them drops it, the next one supplies it.
- **Changed:** a dataset refresh gives a new row version only to rows whose content changed, and taking back a temporary dataset now gives one too.
- **Changed:** applying a preset that has no rows, only permissions or rules, leaves the datasets and their additive permissions.
- Applying a preset gives each new row a stored `versionnumber` that matches its ETag. Back up your local changes before
  reapplying a preset. Overlapping plug-in and request writes now get distinct versions when their changes commit.
- Run scripts from trusted data packs while you use the local site. Start and stop scenes in **Lense → Tweaks**,
  **Data → Scenes** in `/_sim/`, the CLI (`paqvilo mirage scene`) or the API. In the demo, try **One editor**
  with the default data or apply **Team account workspace** for **Busy office** with ten concurrent editors.
- New: `temporary: true` on a dataset of a startup profile. The next start without it takes its data back and names what it kept. A start also lists the datasets of other profiles that the state holds.
- Rows of a dataset file belong to the file: a start and a refresh write its columns, and keep columns that the project added. `DATASET_ROW_COLLISION` names a preset that supplies the same columns.
- A dataset of a startup profile fills the row of an earlier dataset file: it writes the columns that the file does not have, also without `patchRows: true`. The columns of the file win over a later dataset without `patchRows: true`, and a `null` in the file stays empty. When the file drops a column or a row, the value of the later dataset returns.
- `DATASET_COLUMNS_LOST` (warning) tells when that is not possible and a column has no value: for a file with `patchRows: false`, and when the file or the later dataset is `temporary`. `compare-data`, its `--draft`, `inspect`, `preflight` and the start report it, and `compare-data --fail-on-rule DATASET_COLUMNS_LOST` fails on it.
- `--refresh-dataset` of one dataset leaves the columns that a later dataset or dataset file wrote into the same rows. When a dataset with `patchRows: true` no longer has a column, the value from before returns.
- When a dataset file writes one date of a row whose dates `asOf` keeps fresh, the other dates of the row keep moving.
- Refreshing a dataset file gives a column that the file no longer has the value back that it had covered, such as that of a preset, or removes it. The row gets a new version, so an older `ETag` no longer matches. This also works for a file that lists no columns and for a preset's row that the file no longer names.
- **Fixed:** a refresh that changes the primary key of a dataset file keeps the columns that only the project added.
- **Fixed:** refreshing a dataset to another primary key is refused with `DATASET_KEY_CONFLICT` when any other dataset states a different key, whatever their order, and to another entity set with `DATASET_ENTITY_SET_CONFLICT`. The state stays as it was. To change the key in several datasets, refresh them in one start.
- **Fixed:** after a refresh, a table has the mapping that a new state would have. A key, column or name that the dataset no longer states does not stay behind and block a later dataset.
- **Fixed:** a kept state accepts new datasets before an existing one when a new state does, also when one of them supplies the target of a link or replaces a row that repeats an alternate key.
- Fixed: a start is no longer refused, naming a dataset, when a Solution changes a primary key that the dataset never stated.
- Fixed: a preset saved in the state that states another primary key or entity set than a Solution is refused when it is applied. Before, the Solution replaced its mapping silently.
- Fixed: an entity set that a dataset or preset states takes the place of one that Mirage took from the `LogicalCollectionName` of a Solution table.
- A primary key or entity set that a dataset, a file of captured rows, a data pack or a Solution states now takes the place of one that Mirage guessed from the table name, whichever comes first. Before, a start could fail with `DATASET_KEY_MISSING` when a template named a captured link table.
- A temporary dataset that is taken back now takes its table definitions along, so another dataset can state another primary key for the table. If rows that were not there before the datasets are still stored by the key, such as one that you added, it stays, and the new warning `DATASET_KEY_KEPT` names it.
- When the last dataset that describes a table stops or drops it, rows that were there before the datasets no longer keep its key mapping, as in a new state. A state that already had the dataset keeps the mapping until you delete these rows or start with a new state.
- Fixed: `mirage data scaffold` before the first start no longer makes the start fail with `DATASET_KEY_CONFLICT` when a dataset states the key of a many-to-many link table. The scaffold writes no rows into link tables whose primary key no Solution states and lists them in `linkTablesWithoutKey`.
- Fixed: `mirage data scaffold` links the generated rows of both tables in a many-to-many link table whose key a Solution states. Before, the rows named no record.
- Added: the portal matrix shows the link tables that the scaffold leaves empty because no Solution states their key.
- **Fixed:** a refresh no longer duplicates rows of the base preset of a dataset, fails on a dropped row that other data needs (it stays, and `keptRows` names it), or leaves columns behind after `patchRows: false` or `temporary` was removed.
- **Fixed:** taking back a temporary dataset no longer deletes a row that another dataset has too.
- **Fixed:** dates that a dataset fills into a row of a dataset file move with `mirage.time.asOf`.
- **Fixed:** a row of a temporary dataset that you edited stays when the dataset goes, also when the dataset gave only its ID or another dataset wrote over its columns. The start names it with `DATASET_ROWS_KEPT`.
- **Fixed:** when another order, a refresh or the end of a temporary dataset brings a hidden row to light, a kept state refuses an unresolved lookup, a repeated alternate key or a value that does not match the columns, as a new state does, and stays as it was. A start that was accepted before can now be refused: correct the dataset, or name the datasets as before.
- `mergeDataset()` with a `sliceId` records what it wrote, so its slices can be refreshed like those of a start.
- `mergeDataset()` with a `sliceId` and `simulator.applyDataset()` with an `id` store the same rows as a start: they also write the columns that a dataset file with the same row does not have, and `mergeDataset()` with a `portal` grants the `personaRoles` of the fragment. What its option `basePreset` brings is ordinary data, which a refresh leaves alone.
- `PACK_RULES_NOT_INSTALLED` is not reported after you applied a preset of your own that has rules.
- `preflight --preset-mode always` tells when the preset has no data and a further dataset would be refused.
- `DATASET_PERMISSIONS_INACTIVE` names a dataset whose table permissions do not count because the grant source
  is `exported`.
- Repeated startup slices of a dataset avoid rescanning unrelated tables for the highest row version.
- A row that Mirage creates itself has its `versionnumber` at once, not only after the next start.
- A reset numbers row versions as a new start does, and no longer reports unchanged rows as edited.
- Rows of virtual tables have no version of Mirage's own; the provider's is used.
- Rows that the sources, a data pack or Mirage itself seed have a `versionnumber` from the first start on. `$filter` and `$orderby` on `versionnumber` find them, and their ETag stays the same across restarts until the row changes.
- Fixture checks report lookups to the wrong table, text that exceeds the column length, duplicate alternate
  keys, values the column type cannot hold, too many decimals, numbers outside the column's range, a status
  reason of another state and lookups stored as bare text. Build any saved field index again with
  `schemaFieldIndex` or `fieldIndexFromMappings`: one of an earlier version is refused. A partial export checks the
  constraints it declares. A project test that expects no findings can fail on rows that passed before.
- `schemaViolations` takes `lookupId` (`'guid'` or a function). It also reports a lookup ID that is empty or
  not a text, a table name that is not a text, and a wrong target written as `logicalName`.
- The state file is rewritten only after `compactionIdleMs` without a write; a pause between the writes of a running flow no longer starts a rewrite.
- A row write, also one of a cloud flow, no longer copies the parts of the local state that it does not touch:
  imported security findings, table permissions, plug-in rules, managed layers and the history of other flow
  runs. In a large organization, a flow that writes many rows settled in about a third of the time or less.
  Writes still take longer in a table with many rows, and the first write after a definition changed rebuilds
  what depends on it ([runtime performance](../mirage/docs/runtime-performance.md)).
- Mirage reports `STATE_SETTING_UNKNOWN` for a key of the state settings that nothing reads, with the nearest key
  or its right place.
- Persona copies take far less memory: a copy no longer clones its state a second time and holds the text it
  has in common with its parent once. With a 140 MB state of sparse rows a copy adds about 45 MB instead of up
  to 490 MB. Fixed: a change to the column definitions of the SDK message tables in one runtime reached the
  other runtimes of the same process.
- A persona can be launched as its own copy at the levels `simulation`, `deep` and `dry-run`. The launch was refused with 409 `StateConflict` or 404 `PersonaContactUnavailable`. The copy starts from the current state of its parent and never reads or writes the DATA files of a pack.
- `paqvilo mirage reset` of a state of an earlier version also clears its captured page shell and the note of a reset before it. Take the shell again with `paqvilo mirage capture-shell`. When a write to pack data files was interrupted in such a state, the reset names the ways out.
- `paqvilo mirage reset` clears the local data of one site and keeps captures and evidence; `--dry-run` lists
  what would go. `runtime.reset({ keepCaptures })` and `resetState()` do it from code.
- `mirage reset` deletes only what a start creates: it follows no links, keeps files of others and refuses a
  path that holds no state, with the list of what it found there. Files of your own in the `.records` folder
  stay and are listed.
- `mirage reset` no longer overwrites or deletes another file, state or folder at `<state file>.reset.json`. It refuses with `ResetNoteTaken` before it changes anything, also with `--dry-run` and for a state of an earlier version. A start refuses such a file too and no longer takes another state for the note of a reset.
- `mirage reset` keeps files in a storage folder whose names only resemble temporary files of a storage, and empty folders of your own.
- `mirage reset` keeps file contents when another state file of any name, or a file it cannot read, lies beside the state. A reset no longer keeps file, audit, export and sharing details of the records it cleared.
- `mirage reset` keeps file contents shared with another state file also when that file starts with a lot of white space, is in UTF-16 or is too large to check.
- `paqvilo mirage reset --state <file>` works in a folder without a catalogue.
- `paqvilo mirage reset` of a stopped site keeps the pictures and files of the users it keeps.
- The cleanup of local file storage leaves files that Paqvilo did not make.
- New warning `RULE_FILLS_PLATFORM_COLUMN` for a pack rule that fills an autonumber, calculated, rollup or
  formula column; `schemaViolations` reports such rows with `platformValues: true`. `mirage inspect` also
  reports the rule findings of the startup preset.
- Data pack rules take `values`: expressions worked out once per write and read as `$values.<name>`, never
  stored in a row.
- Rows that a data rule creates or updates through `secondary` have the system columns of a direct write: the
  dates, the state and, with a local organization, the creator, modifier, owner and row version. Values the rule
  sets itself still win, so a rule that sets the dates by hand keeps its values.
- An owner that a data rule names for its own row brings the owning user or team and the business unit with it,
  and the update of a delayed rule names the user of the triggering write as the modifier.
- A delayed rule that a startup profile switches on with `pluginRules` now does its work. Whether a delayed rule applies is decided with the write; switching it, or the steps it models, later does not change a job that waits.
- A partial mapping for a standard [elastic table](../mirage/docs/dataverse-api.md#elastic-tables-and-search)
  keeps its elastic limits, including 500 rows per page. Ordering by multiple columns or a lookup now fails.
  Use one supported sort column and follow the next link. Tracked pages preserve distinct partitions even
  when their names differ only by case, accents or trailing spaces. Elastic collection and saved view
  links retain the original page size when resuming by offset.
- A column security profile that lists the same permission twice stores it once. Two permission IDs with equal rights for one column are stored once too, with the first ID. One permission ID with two columns or two sets of rights, and two IDs with different rights for one column, are refused with 409 `SecuritySeedIdentityConflict`. For two IDs the message names the profile, the column and both IDs. Correct the profile file.
- A role file that lists a privilege at different depths is still refused, now also by a Solution import into a running Mirage. The message names the role, the privilege and the depths.
- On a site with enhanced authorization, table permissions that give a generated role one privilege at two depths (two spellings) now stop the start with `SecuritySeedIdentityConflict`, as a role file does. Before, a visitor's first request failed. Correct the table permission or the schema name of the table.
- A role or profile file that contradicts itself is refused at a start also when you changed that role or profile in the kept state.
- A Solution role file that lists a privilege more than once with the same depth no longer stops the next start with `SecuritySeedIdentityConflict`. The role gets the privilege once.
- On a site with enhanced authorization, the same refusal no longer follows when the schema name of the contact table is lower case.
- Sites that share an organization start below level `deep` also when a Solution role has a privilege on a table that only one of them names.
- Create and Update, over SOAP and in a plug-in, refuse a reference to a table that a Customer, Owner or custom
  multi-table lookup does not take, with the codes and texts of Dataverse. Before, a plug-in could store such a
  reference. An empty table name is accepted for a lookup with one target, also in Upsert and the bulk
  messages, and refused for lookups with several targets. `CreateMultiple`, `UpdateMultiple` and
  `UpsertMultiple` over SOAP name all missing rows of a custom table in one fault, and a Dataverse Web API bind
  to a row that does not exist names the table by its schema name.
- A Solution without a version gets `1.0`, and a version stays as written, as recorded. Creating or updating a
  `solutions` row with a version that is not two to four numeric parts answers 400 `0x8004f01e`, and the
  provision manifest takes two to four parts.
- An invalid backend grant is refused with its value and the allowed operations.
- Changing the parties of an email asks a local user for Append To and Append on Activity, and Append To on Contact for a contact, as Dataverse does. The same holds for "Update a row" in a flow and for the grants that `mirage inspect` lists.
- A flow, plug-in service or other backend with explicit grants writes the parties of an activity with its grant on the activity. It needs no grant on `activityparty`.
- Standard data model sites have the web roles of table permissions in the Dataverse API:
  `adx_entitypermission_webrole` as navigation property and intersect table. A Solution with a few columns
  of a site table, such as `adx_webrole`, no longer hides the platform's columns.
- Expand `roletemplateid` on a role or follow `role_template_roles` back to its roles.
- [Auditing](../mirage/docs/dataverse-api.md#auditing) records changes to tables from Solutions and respects
  excluded columns. Record, association and sharing changes in a single change set share an audit transaction
  ID. Changes made while the old version missed the events have no history to recover.
- [OData filters](../mirage/docs/runtime-performance.md#filtering-many-rows) reuse relationship metadata during a
  read. Looking up several text codes with `or` now compares each value against the set of codes once. Large
  reads can still scan every row.
- Dataverse Web API reads without `$select` take time in proportion to the number of columns. A read of 400
  columns takes less than half the time.
- To test retry handling for one table, add `{ table: account, answer: 429, retryAfter: 5, times: 2 }` to
  [dataverse.faults](../mirage/docs/dataverse-api.md#failures-on-request). Other tables keep answering normally.
  After a limit changes, the retry delay accounts for both the request count and the execution time window.
- The [Dataverse request log](../mirage/docs/dataverse-api.md) shows the query of each request and the parts
  of a `$batch`. Literal values of the query, unquoted ones in function arguments and lists included, are
  hidden unless the trace level is `full`; the path is kept as sent.
  `GET /_sim/api/dataverse/requests` takes `since` and `appId`, and `dataverse.requestLogSize` sets how
  many requests are kept (default 5000, before 500). `GET /_sim/api/dataverse/requests/groups`, also in the
  administration, groups the requests of the last 5 minutes by application and query with their share of the
  request limit.
- Each failed item of an `ExecuteMultiple` or a Dataverse `$batch` is listed in `/_sim/api/diagnostics` with
  its index, message, table and fault code, and the request log shows `failedItems` for the batch. A single
  SOAP request that faults, and a failed `ExecuteTransaction`, are listed like any other failed request.
- The request audit shows `entityprimarykeyname`.
- Web hook contexts of changes made without a request user (administration, pack rules) carry
  `InitiatingUserId`, `UserId` and `BusinessUnitId`.
- `timezoneruleversionnumber` of a row is the rule version of the time zone of the user who writes a date (`usersettings.timezonecode`), for example 4 for UTC and 0 for Chisinau, also when a PreOperation step fills the date. This covers the 88 time zones whose rules all have the same version; the other 53 get the version of UTC.
- The local Azure Storage endpoints no longer close idle connections on a timer.
- A write to a row that the waiting plug-in step or hook of another request holds now waits for that
  transaction, up to 120 seconds, instead of failing with 409. A web hook, or a service called by a flow run
  inside a transaction, can still change a row of the write that waits for it: it is answered at once and that
  write ends with 409, as does any other client that is not a browser page and writes the row during such a
  call. A plug-in's service gets the same when it sends the plug-in's correlation id.
- Closing the runtime, or a reset, answers a request that waits for a row at once (503 `HostEnded`, 409
  `StateReset`). An upsert that waited for a row which was then deleted creates it: keys, preconditions and
  rights are checked after the wait.
- A Merge, QualifyLead, WinQuote, goal Recalculate, AddToQueue or link request that waits for a row another
  request holds decides on that row as it is after the wait. Adding or removing a collection-valued `$ref`
  waits for the related row instead of answering 409. Requests that keep waiting for one row do not hold back
  queued work.
- Every message that changes a stored row waits for a row that the waiting plug-in step of another request has
  changed, among them `Dequeue`, `ClearWorkQueue`, `SetBusinessSystemUser`, role, team and solution messages.
  Rows of elastic tables count as well. `ImportSolution`, `StageAndUpgrade` and a change set that had to wait
  complete instead of failing with 409, and `CommitToGit` makes one commit.
- A page of a code app behind its development server, and every part of a `$batch` that began before the call,
  wait like other pages while a web hook is asked.
- On Windows you can choose the [modern .NET host](../mirage/docs/dataverse-plugins.md#choosing-the-plug-in-host)
  with `$env:PAQVILO_CLR_RUNTIME = 'dotnet'` before starting Mirage. The default remains .NET Framework.
  An inaccessible host file or refused launch now reports 503 `LocalPluginHostUnavailable`. A content mismatch
  still reports 409 `LocalPluginSourceChanged`.
- Windows SDK discovery also checks `%USERPROFILE%\.dotnet` and `%LOCALAPPDATA%\Microsoft\dotnet`. Companion services
  that launch `dotnet` can use these installations without a PATH edit.
- With `PAQVILO_CLR_RUNTIME=dotnet` the plug-in host is built as `paqvilo-plugin-host.dll`.
- `paqvilo mirage plugins build` compiles the registered plug-in assemblies from your sources, skips unchanged
  ones and works as a start command; `plugins check` tells which are out of date. The stale-build warning at start also covers
  sources in a nested `Bin` or `obj` folder that the project compiles.
- `paqvilo/mirage` has `buildPlugins`, the script form of `paqvilo mirage plugins build`. Pass `{ check: true }` for `plugins check`.
  It resolves to the report that the command prints with `--json`.
- `paqvilo mirage plugins build` builds older projects whose `packages` folder is missing, also with an
  `EnsureNuGetPackageBuildImports` target, analyzers or build events that name it. A failed build says what to do
  about parts that need Visual Studio, Windows or a missing file.
- `paqvilo mirage plugins build` and `check` compare the registered version, culture and public key token each time, and find replaced copies of referenced projects. A registered type that the build does not define is the warning `PLUGIN_TYPE_NOT_IN_ASSEMBLY`. A local plug-in build whose culture differs from the registered full name is refused. Assemblies with copied files build once more after the update.
- `paqvilo mirage dotnet-builds` builds again when a native library in the output was replaced. `findDotnetSdk()` in `paqvilo/mirage` tells a script which .NET SDK the builds use.
- A plug-in build record of an earlier form is built again.
- A Solution step finds its plug-in type whether the step or the type is written as a class name or
  assembly-qualified. An ambiguous name is reported as `PLUGIN_STEP_TYPE_AMBIGUOUS`.
- A plug-in step of an uploaded assembly that a setting or a saved choice runs in `clr` is no longer reported as `PLUGIN_CLR_PREPARATION_FAILED` "No exact trusted descriptor" at each start of a portal. A step whose assembly is missing is still reported.
- The mode of a plug-in step can depend on the record: `cases` of its `operations` entry run, for example, the
  real code for some kinds of a record and a pack's rule for the others. A rule that names such a step in
  `pluginSteps` stands aside only for the records whose case runs the step. `mirage inspect`, the start
  summary, the administration page and `mirage operations list` show the cases, each execution reports the
  case that matched as `PLUGIN_STEP_CASE`, and a start reports cases that can never match and columns that the
  table does not have.
- A plug-in step with `cases` refuses a request only where it runs. A step that its filtering attributes leave out no longer refuses a `CreateMultiple`, `UpdateMultiple` or single write.
- An asynchronous step whose Targets choose different modes, or whose condition cannot be evaluated, fails its own job. The records stay written, whatever other steps are registered.
- In a bulk request, `cases` of `Create` and `Update` steps are chosen before the steps of `CreateMultiple` and `UpdateMultiple` can change the record, as in a single request.
- A bypassed plug-in step no longer refuses a write because a condition of its `cases` cannot be evaluated.
- Operation settings and declarative rules can name a plug-in step by type, message and table, such as
  `plugin-step:Contoso.Orders.Stamp/Create/x_order`.
- `mirage inspect` reports `pluginRules` switches that the modes of the plug-in steps make needless
  (`SETTING_WITHOUT_EFFECT`).
- `mirage inspect` hints at plug-in assemblies that refer to an HTTP client type.
- A flow whose row trigger names a column the table does not have, in the filter rows or the select columns, no longer runs for any change, as in Power Automate. `FLOW_TRIGGER_SUBSCRIPTION_FAILED` names the column.
- A flow in which an action reads `body()` of an action that is not on its `runAfter` path, or that initializes a variable twice, no longer runs: Power Automate does not turn it on. `mirage inspect` lists it as `unsupported` with the reason. Put the action that is read on the `runAfter` path, or initialize the variable once.
- A flow that gives related rows in a field of their own (`item/<relationship>`) no longer runs: Power Automate does not turn it on. `mirage inspect` lists it as `unsupported` with the reason. Put the whole row in one `item` expression instead. Activity parties keep their field.
- "Add a new row" in a flow takes the whole row as one expression in `item`, with its related rows, as in Power Automate.
- "Add a new row", "Update a row", "Upsert a row" and "Get a row by ID" in a cloud flow answer with the keys
  recorded from Power Automate: `@odata.context` always, `@odata.id` and the other full metadata unless
  "Return Full Metadata" is No, and no empty columns. An address names the organization and the Web API version
  of its action, so a later action can read the address of the written row.
- The answer of a row action and the body of a row trigger hold the columns that a synchronous plug-in step
  wrote after the row was saved. The body of a row trigger has no `@odata` names and no formatted values, as
  recorded; read `_statuscode_label` and `_statecode_label` for the labels and `RowVersion` for the version.
- Cloud flows find actions, variables and parameters in any letter case in `outputs()`, `body()`,
  `actions()`, `variables()`, `parameters()` and `runAfter`, as recorded, and `FLOW-EXPR-002` no longer
  reports such a name. A flow that reads `outputs()` of an action, or a variable, that it does not have is
  refused with the recorded text instead of failing in the run.
- Cloud-flow variable types written with a capital first letter (`Integer`, `String`, …) are accepted in inspection and at run.
- A cloud flow and a plug-in can create rows together with their related rows, and write the activity parties of an email (sender, recipients, addresses without a row), with the privilege checks of the Web API. A flow can then send it with `SendEmail`. A flow user now needs Append and Append To for the rows that a write binds.
- When the trigger of a cloud flow connects as a data pack principal, each Dataverse action now runs as the identity of its own connection. Before, every action ran as the trigger's principal. Readiness in `mirage inspect` follows the same rule.
- C# scripts of custom connectors use the .NET SDK that the builds use, also when it is not on `PATH`.
- A stored connector token with an unreadable expiry is fetched again.
- A write asks only the flows whose trigger names its table and operation, so flows on other tables no longer slow it down.
- A flow turned on or off in a transaction that is rolled back no longer keeps that state for later writes.
- A failed cloud flow run names the action that failed it: `failedAction` in `flowRuns()`, the
  `/_sim/api/flow-runs` answers, the flow runs page and the diagnostics, with its path through scopes, branches
  and loop turns, its error code, status code and message. The error of a failed run no longer names an action
  whose failure was handled, or the scope around the failed action.
- `flowRuns()` on the simulator and on `connectRuntime` lists cloud flow runs. Each run names the row that
  started it.
- `mirage inspect` lists under `flowReadiness` whether each activated cloud flow runs from the export, under which
  conditions (`runs-when`), what configuration it still needs, or which connector or action has no local support.
- `mirage inspect` judges a cloud flow as its local run does in more cases: lists over the limit of 100 items, empty lists, fractions added to whole numbers, rows, changesets and queries that the connector refuses, and child flows that never start or give no good answer.
- Actions that can never run, and mocked or disabled ones, no longer make a flow `unsupported` or ask for an identity.
- `mirage inspect` follows variables that keep their first value and Compose actions with fixed values: an action behind a condition that they decide counts only when it runs.
- New conditions in `runsWhen`: `list` for a list whose length only the run knows, and `row` for a row that the run builds. Flows that loop over queried rows now show `runs-when`, unless the List rows action has a fixed `$top` of 100 or less: a loop or data operation over its rows has no condition of at most 100 items.
- `onlyWhenBound` lists the privileges that a bind built by an expression needs only when it names a row.
- `mirage inspect` judges cloud flows for each startup profile of a site. When the results differ, `startupProfiles` and `otherProfiles` name the profiles. `STARTUP_PROFILE_REFUSED` names a profile that cannot start.
- `mirage inspect` no longer says `runs` for a flow whose changeset lacks a grant, whose trigger cannot subscribe or cannot be read, whose table or select column is not defined (`metadata` need), whose Recurrence, connector or action trigger has no local activation, whose trigger condition calls an unknown function, or that expands a many-to-many relationship.
- `inspect` no longer reports a flow as `runs` when the identity of an action may not execute its bound action, unbound action or function, or lacks the privilege that a custom API names.
- `mirage inspect` no longer says `runs` for a cloud flow whose action runs a message that nothing handles: a name that no Solution or start data defines, or a custom API whose plug-in has no local implementation. The `message` need names the action and the message, with the reason that the run gives.
- `mirage inspect` reports a data pack identity that runs a message without a `systemuser` row (`systemuser` need). It reads the rows of the saved state, the startup preset and the datasets for that. When only a start or the run can tell, for example because a data pack generates the rows, the verdict is the new `runs-when`, and `runsWhen` names the condition.
- `mirage inspect` no longer says `runs` for a cloud flow that stays a placeholder because an action names no connection, or because a data pack handler and another flow share its name. It says `needs-configuration` and names the mode setting that activates the flow.
- `mirage inspect` checks each action of a flow, and its row trigger, against the identity of its own connection. A flow that reads as one user and writes as another no longer lists missing privileges for both; a `privileges` need names the connection `reference` when a flow has several identities. A row trigger whose own connection has no Dataverse identity is reported.
- `mirage inspect` lists under `errorBranchNeeds` what only a failure needs: privileges, a local address for an `Http` action, configuration of a child flow, a message that nothing handles or a missing `systemuser` row. These no longer change the verdict.
- `mirage inspect` names the Append and Append To privileges that a local user lacks for binds, related rows, activity parties and many-to-many relationships of a flow. Such a flow was reported as `runs` and then failed.
- `mirage inspect` lists the `create` of an "Update a row" under `onlyWhenMissing`, because only a missing row needs it. It no longer makes the flow `needs-configuration`. The preflight `grants` keep the full `operations` and mark such an operation with `onlyWhenMissing`.
- `mirage inspect` lists under `onlyWhenOwnerChanges` the Assign privilege that a flow's user lacks for an update that names an owner. A note says that the new owner needs Read on the table.
- `mirage inspect` lists under `dependsOnRow` the privileges that a flow's identity holds for a part of the rows only, with their depth. Neither field changes the verdict. `runs` means that no privilege is missing, not that every row is within reach.
- `mirage inspect` no longer calls a cloud flow `unsupported` because of a child flow that only a failure
  reaches: the flow `runs`, and `errorBranchBlockers` lists the call and the reason. The checks of child flows
  are those of the run: a Draft child runs and is a note, and a child needs no `exported` mode of its own.
- A flow that calls a child flow needs only what the child does before its Response. When the child answers only on some of its paths, the parent is `runs-when`.
- `mirage inspect` lists in `draftFlowReadiness` the flows that the export does not activate, whether the
  configuration activates them and whether they would run, so an exported Draft flow that can replace a
  hand-written rule is visible.
- An environment variable without a value is a note when nothing on the normal path of the flow reads it.
- `mirage inspect`: `flowReadiness` now reports functions that do not exist, relationships and filter columns that the Solutions do not define, and knows the tables that the other sites of a shared organization name.
- `inspect` reports a flow as `unsupported` when one of its actions fails by its definition alone, such as `item()` outside a loop or a fixed value of the wrong type.
- A flow that a Terminate always ends as Failed, and a second Response after the first, make the verdict `unsupported`.
- A variable of an unknown type gives one blocker, and a null case of a Switch is named in its message.
- `mirage inspect` no longer stops with exit 1 when one flow's definition cannot be judged; that flow is `unsupported` and the blocker names the flow and the action.
- `paqvilo mirage app-inventory --strict` fails for every broken view it lists: a grid view beside a named lookup view, the view of a form's subgrid also when the site map does not open its table, a subgrid whose view or table is missing, and a view whose FetchXML cannot be read (new kind `view`). Strict preflight reports the missing columns of the same views.
- `paqvilo mirage app-inventory` and `modelDrivenInventory()` list the site map, dashboards, tables, forms,
  views and commands of the model-driven apps, and what the local app does not support.
- `paqvilo mirage app-inventory` and `modelDrivenInventory` report Solution roots that are absent, unreadable or empty, and list standard tables that no Solution exports as `standard` instead of unsupported.

### Power Pages and administration

- The portal Web API and the file API always answer as the recorded sites do. The former local answers (`local`, `diagnostic`, `dataverse`, `invalid-format`, `root`, `modeled`, `contact-required`) are removed, and a configuration that states a removed setting or value is refused: see [Settings that were removed](configuration.md#settings-that-were-removed). Scripts that read a row from `Prefer: return=representation`, or an ETag of a file download must be changed; they fail on a hosted site too.
- The portal Web API refuses a `$ref` write and an `@odata.bind` in the order recorded on a hosted site. An
  unknown navigation in a `$ref` answers 400 `9004010A` (before: 403 `90040101`). A missing row in the address
  answers 404 before `Webapi/<table>/fields` is asked, also for `PUT`. A bind to a missing row answers 404 also
  when the lookup is not listed; a `PUT` of a `$ref` still answers 403 there. The 404 has `cdscode`
  `0x80040217` where Dataverse refuses ([the order of the checks](../mirage/docs/dataverse-parity.md)).
- The portal Web API checks the rights of an `@odata.bind` in the order recorded on hosted sites of both data
  models: Create or Write, then Append To on the written table, then the named row, then Append on that row. A
  visitor without Create, Write or Append To gets the same 403 whether the named row exists or not, and a refused
  request writes nothing. The refusals 90040102 and 90040106 carry the recorded inner error types.
- `/_api`: `$select` matches a lookup by its navigation property, letter case included, as a hosted site
  does. When that is spelled differently from the column (`x_cat` with `x_Cat`), the column name answers 400
  `9004010A`, also beside a listed column. The exact navigation property answers 403 All Columns alone, and is
  left out beside a listed column. Select `_x_cat_value`, and list that name in `Webapi/<table>/fields`.
- `/_api`: a `POST` to the `$ref` of a collection answers the plain 404 when the addressed row or the named
  row does not exist, before it reads the body and also under another host. A `PATCH` of a missing row answers
  404 before the column list refuses its `@odata.bind`. With `webApiRequestBody: portal-classic`, a `$ref`
  body inside a JSON string that names a missing row answers 403 for a navigation that is not listed, and
  otherwise 404 with the Dataverse code.
- `/_api`: with standard authorization, a list that a visitor reads only through a long chain of Parent
  permissions answers as a hosted site does: 501 from four lookups (a Contact permission at the top counts as
  one), and no rows for exactly three lookups to a Global permission. For the listed table, a Global Read permission, a read
  by id and `?fetchXml=` are not affected; a table in `$expand` follows its own path, see below.
  `observed.odataGlobalGrantParentPaths` is only needed for a site that answers 501 although the visitor has a Global Read
  permission.
- A table in `$expand` of the portal Web API now follows the length of its own Parent path, in a list and in a read by ID: empty over three lookups to a Global permission, 501 `0x8006088a` for the whole request over four or more. Mirage returned the rows.
- A list, a subgrid and an `entityview` of a table that the visitor reads only through a Contact or Account permission without its relationship now fail as on a hosted site. Mirage showed "access denied" or no rows. The new finding `PERMISSION_RELATIONSHIP_MISSING` names the permission to correct.
- A Web API list of such a table answers 500 also when a Parent permission stands beside it, and on the enhanced data model so does a `fetchXml` read.
- A read by ID without a sign-in names the table of the row in its 403, not the table in `$expand`.
- The portal Web API stores the parties of a new email and refuses them with 403 `90040106` without a table permission on `activityparty`. Every email created there gets its Owner party.
- New warning `WEBAPI_STRING_BODY_REFUSED`: a page sent its object as a JSON string to `/_api`. It names the
  table and `observed.webApiRequestBody`. The answer is still 400.
- With `webApiRequestBody: portal-classic`, a related create and a `PUT` of one column accept a body that is a JSON string, as they accept an object.
- Permission checks of joined tables no longer count towards the FetchXML join limit.
- The display column of a choice in a `link-entity` no longer answers 500; it is accepted without a value. This
  is not recorded on a hosted site.
- An outer FetchXML join to `mspp_webrole` returns an empty `mspp_name`, as on a hosted site. Join
  `powerpagecomponent` and read `name`. `/_api?fetchXml=` with a joined table that does not exist answers
  500 `9004010A` instead of 404, and a 403 for a many-to-many join names the related table instead of the
  intersect table.
- A file or image upload through the portal Web API that waits for a row keeps its bytes.
- A block or chunked upload in a change set that waits for a row is stored.
- After a refused commit of a block upload, one corrected block is enough with a storage provider too: the blocks that the commit did not name can still be committed. A storage sweep between two commits no longer removes blocks of the upload. Providers need no change.
- Table permissions: a permission with a parent permission and no web role of its own now applies to the web
  roles of its parent, with its own scope and rights, as on a hosted site. `PERMISSION_ROOT_ROLE_MISSING` names
  the parent permissions that were followed.
- A table permission no longer keeps the web roles of a parent permission after the link to it is removed.
- That a table permission takes the web roles of its parent is recorded for a Global and a Parent permission directly
  below a Global one, with standard authorization. Mirage applies it to the other scopes, longer chains and enhanced
  authorization too.
- A table permission without a web role that takes its roles from its parent permission is no longer reported
  as unusable by the import. `mirage inspect` and `mirage preflight` report
  `PERMISSION_ROLES_FROM_PARENT_LINK` for it on the standard data model, where saving the scope of such a
  permission drops its parent link; local Dataverse writes of `adx_entitypermission` drop the link as recorded.
- Mirage reports `PERMISSION_ROLE_LINKS_REPLACED` when local rows of `adx_entitypermission_webrole` take web
  roles away from table permissions, with their number and the preset or dataset that supplied them. Rows that a
  dataset merges into the web role memberships no longer drop the roles assigned to contacts and personas.
- A table permission of a web role that the contact does not hold no longer changes the answer when a held web role has the same name. The web roles of `user` in Liquid and the cached header and footer follow the role too.
- Table permissions are imported with their name, so corrections and deployment profiles can name them.
- With [enhanced authorization](../mirage/docs/dataverse-parity.md#enhanced-authorization), use
  `observed.enhancedReadGrants` to record which Read privileges a generated role actually has. A missing
  privilege can restrict inferred access. A recorded grant alone cannot give a user access. Deep permission
  chains remain supported, with separate settings for the OData query behavior.
- A Restrict Read page rule without web roles no longer closes a page of an enhanced site that another rule opens.
- Server logic always answers as the recorded sites do. Server logic that read the row from a create answer reads the ID from `Headers.entityId` instead.
- On a site with the standard data model, the answer of a server logic create has no `Expires` header, as recorded.
- The Liquid filters, missing components, redirect records, error pages and FetchXML authoring always answer as the recorded sites do. Their settings are removed, and a configuration that states one is refused: delete the lines that the message names. [Settings that were removed](configuration.md#settings-that-were-removed) lists them.
- `sort_natural` no longer exists as a filter. Use `sort`.
- A Liquid `fetchxml` query of a visitor who is not signed in now shows the rows of joined tables without a
  permission, as recorded on a hosted site (enhanced data model, standard authorization). Only the listed table needs a
  permission. This holds in deeper and mixed joins too: inner and outer, by lookups, to child rows and through
  many-to-many relationships, also of a table with itself, below a listed table with a `Global` permission, and behind a
  lookup or child rows of one with a `Contact` or `Account` permission. Mirage applies this at every depth and in every
  order of these joins. That is wider than the recording: up to four joined tables were recorded, and not every order; a
  lookup behind the many-to-many join of the listed table, for example, was not. `PERMISSION_JOIN_WITHOUT_READ` names
  each such table. A permission of the visitor's own web role limits its own table, except a Self permission on `contact`
  (`PERMISSION_JOIN_SELF_UNFILTERED`). To hide the rows, give the visitor's web role another limited permission on the
  table, or remove the join. The portal Web API still answers 403 `90040120` for such a query.
- Recorded and unchanged: a `Parent` permission on a joined table shows only the rows that have a parent on the
  path of that permission, also when the query joins the table by another lookup.
- Without a sign-in, Liquid `fetchxml` shows the tables joined behind one with a Contact, Account, Parent or
  Self permission, as recorded on a hosted site: the permission filters its own table only. A Self permission
  on `contact` for the Anonymous Users web role does not filter contacts that a query joins by a lookup, in
  Liquid and the portal Web API; Mirage shows these contacts as the hosted site does and reports
  `PERMISSION_JOIN_SELF_UNFILTERED`.
- On a site with the enhanced data model, Liquid `fetchxml` no longer applies a Self permission to contacts joined by a lookup of a table that the visitor reads by a Global permission, as recorded on a hosted site. With Self alone every joined contact shows, and `PERMISSION_JOIN_SELF_UNFILTERED` names the table. Beside a Parent permission only the contacts of the Parent permission show.
- A Contact or Account permission that names no relationship makes a Liquid `fetchxml` tag that lists or joins its table print `Liquid error: Entity Permission <name> <id> Contact Relationship Name field is null.`, as a hosted site does. Mirage returned no rows before. Choose the relationship in the permission.
- Liquid `fetchxml`: the query for a Parent permission directly below a Global one asks for a filled lookup
  and no longer joins the parent table.
- `q.xml` of a `fetchxml` tag lists Parent branches before Contact ones, and on the standard data model it has the branch with the empty ID for a visitor without an account.
- For an unexpected empty Liquid query, check Activity for `LIQUID_FETCH_INFERRED_TABLE`. The finding points
  to the query that used a guessed mapping, including a linked table. Mirage keeps the inferred table and
  existing rows across reloads.
- The Liquid filter `url_escape` leaves a text that is percent-encoded already as it is, as recorded on a hosted
  site: `%22` stays `%22`, and `a+b` stays `a+b`. `%20` still becomes `%2520`, because the filter writes a
  space as `+`. Recorded and unchanged: a request value in a `fetchxml` condition needs no filter, `escape` on
  an assigned copy encodes twice, and `%`, `_` and `[` in a visitor's value stay wildcards in a `like`
  condition ([text from the request](../mirage/docs/liquid-parity.md#text-from-the-request-and-the-user)).
- Forms on Bootstrap 3: `data-form-layout` holds the empty GUID in `Id`, as on a hosted site. Read the form's ID from the `id` of its wrapper.
- A two-option column shown as radio buttons without an exported default now has "No" checked on a new record, so the form posts and saves No instead of leaving the column empty.
- On a site with the standard data model, the Create of a basic form insert now names a radio list without an answer, with null, so `Target.Contains` is true for it as on the hosted site.
- An empty single line of text on such a form is an empty text in PreValidation and null from PreOperation.
- On a site with the standard data model, the Create of a multistep insert step now names an unanswered radio list and an empty lookup with null, so `Target.Contains` is true for them as on the hosted site.
- An empty single line of text on such a step is an empty text in PreValidation and null from PreOperation.
- Multistep forms: an edit step sends only the changed columns to plug-ins, and an emptied line of text as an empty text.
- Multistep forms: a "Query String" step without an ID in the address now edits the row of the first step at every position, as on a hosted site. Before, a third step answered `msg=source-invalid`. An ID in the address still wins, the letter case of its parameter name does not matter, and Next and Previous keep the address as it is.
- Multistep forms: a second insert step on the table of the first step now updates the first row instead of making another.
- Multistep forms: a later step whose ID names no row shows an empty form, and a step without permission keeps its Previous button.
- Multistep forms: the permission message of a step carries the content editor's attributes for a visitor with Manage Content Snippets.
- Multistep forms: when the first step's row is in another table than a "Query String" step, the step shows it and its submit answers 500, as on a hosted site. `FORM_STEP_ROW_OF_ANOTHER_TABLE` explains why and how to correct the form.
- Multistep forms: the progress indicator has the live markup for every type and position on Bootstrap 3 and 5.
- A multistep form with its progress indicator on the left shows the form beside the step list, with the column classes of the hosted site on Bootstrap 3 and on Bootstrap 5.
- Mirage merges a form that a Solution exports as changes only (`solutionaction`) with the layer below it. Removed fields are gone, and unchanged fields and column counts stay. `SOLUTION_FORM_BASE_MISSING` names a form whose whole FormXml no selected Solution holds, and how to add it.
- Uninstalling or importing again a managed Solution that holds a form as changes only now rebuilds the form from the Solutions that remain. Controls of the former version no longer stay. A form without a name in such a Solution keeps the name of the layer below.
- Multi-select choice columns can be used: the list opens, filters, selects all, shows the chosen options and saves them.
- Choices control: chosen items are in rising order of their values, and the keyboard reaches, moves through and removes them as on the live site.
- File columns: choosing an empty file, or files over 122,880,000 bytes in total, on a column that has a file marks the stored file for deletion, as on a hosted site. The next save removes it.
- Image columns: the choose button is hidden while a newly chosen image is shown.
- An address field opens its parts in a popover, and **Done** writes them together.
- An editable text area has no minimum height of its own; its rows decide.
- Every page with the platform's scripts has `SubmitModal()` and `postBackOnSubmit`. Form pages also have the image and file helpers of the platform's form script (`createInputElement`, `renderInlineImage`, `renderErrorMessage` and others), so page scripts that call them run.
- Rich text columns read their configuration from the Solution web resource that the form names, and web
  resources are found in folders that hold several Solutions. The captured rich text editor shows the toolbar
  icons, placeholder and text style of the hosted control; its public files are enough:
  `capture-shell --only-rich-text`.
- On a narrow form, the compatibility editor shows one toolbar row with **More items**. The captured CKEditor toolbar wraps.
- Mirage: on Bootstrap 3 sites a quick view's first address now carries `isprofilepage` and `lang` as on a hosted site, so the first load is given up and the platform's own address is loaded, and a page script that changes the frame before that behaves as online.
- Confined pages can complete the form redirect to the runtime's local sign-in provider. A web role membership
  for another website no longer triggers a missing role warning. It still grants no access on the selected site.
- A plain text filter of a classic list finds the rows that start with the typed text, as the portal does. Put `*` in front to find it anywhere.
- A space at the end of a typed list filter counts, as on the portal.
- On Bootstrap 3, the filter panel of a classic list has the portal's markup for text boxes and check boxes, with the hint about the `*` wildcard.
- List filters draw a text box for FetchXML conditions with `adx:uiinputtype="text"` and filter by the typed text. A list filter of type `and` joins its conditions with `and`; ranges without a name show their values.
- Lists, subgrids and `entityview` show the rows of a table that they join through a lookup, under a Parent, a Self or no permission, as Power Pages does, with outer and inner joins, and `PERMISSION_VIEW_JOIN_UNCHECKED` names the table.
- Lists, subgrids and `entityview` show the joined columns of a table also when the visitor holds a Self and a Parent permission on it, or only one that names no relationship.
- The records of a grid answer name the columns of the listed table in the order of the view's query, then those of joined
  tables. A record with a value in a choice column of a joined table names its state columns first.
- Lists on Bootstrap 5: the Delete dialog has no question when the list's settings give none.
- Grids use `table-responsive` or `table-fluid` by their mobile view flag, on both Bootstrap versions.
- Messages of a list action are visible also with a captured platform stylesheet.
- Closing a grid form leaves focus on the next row menu or dialog if you have already opened it.
- Subgrid and list dialogs keep their default heading, loading icon and button texts when those settings are saved blank.
- In a lookup dialog, choosing a row also enables **Remove value**.
- Lookup dialogs, opened dialogs and collapsed parts of Bootstrap 3 sites have the platform's markup.
- **Changed:** a second `$(group).datetimepicker({…})` on an existing picker is ignored, as on a site. Use `$(group).data('DateTimePicker').options({…})` or a setter such as `.format('DD/MM/YYYY')`, or call `.destroy()` first.
- **Changed:** the bound box of a date field no longer raises `change`, as on a site. Listen for `adx:datetimepicker:change` on the bound box, or `dp.change` on the picker's group. `adx:datetimepicker:init` lets a page change the options before the picker is made.
- **Changed:** setting the bound box from a script no longer moves the picker. Call `.data('DateTimePicker').date(…)`.
- **Changed:** the format with which the page opened decides what is stored. A later format that adds seconds shows them and does not store them.
- Date fields open a calendar like the one of a hosted site, at the field, instead of the browser's own
  chooser. Tests that used the former local **Today** and **Clear** buttons open the calendar first and use
  `[data-action="today"]` and `[data-action="clear"]`.
- With `maxDate` at midnight, an empty date field refuses its last day, as on a site. Use `maxDate(day.endOf('day'))`.
- `date('2026-03-19')` needs the format of the field, and a typed date-only value is now a full timestamp in the bound field.
- Date picker: on a box without a `DateFormatValidator` a typed date now throws as on a site, after a warning in the console, and no `dp.change` is raised until the calendar opens. `change` handlers bound after the picker do not run, and a script that calls `.trigger('change')` stops there.
- Date fields follow the platform's picker step by step: Today and Clear leave the calendar open, the keys and Tab work as on a site, and text that is not a date stays in the box and stops the submit.
- Date fields and pickers now answer like the platform's picker: all its options and methods work, among them `disabledDates`, `enabledDates`, `daysOfWeekDisabled`, `disabledHours`, `stepping`, `defaultDate`, `viewMode`, `showClose`, `sideBySide`, `inline`, `calendarWeeks`, `icons` and `keyBinds`. An unknown option throws, as on a site.
- The local date picker no longer sets a date outside `minDate`/`maxDate` through Today or `date()`; it raises `dp.error`, as the platform's picker does. Blocks of years that hold both limits can be opened, and `destroy` removes the picker's listeners and data.
- An authored date picker respects its limits when it takes the current date, and reports each value once.
- Date picker: a calendar with a clock opens on a day that does not start at midnight.
- Date picker: the calendar of a form field stays open on a click on another field's calendar button, as on a site.
- The calendar of a date field on a Bootstrap 5 page has the classes, roles and symbols of the platform's calendar there.
- The button of a read-only date field works when a page unlocks the field.
- When the picker refuses an option of one date field, the date fields after it stay without a picker, as on a site.
- The switch between days and clock uses the page's own `collapse` plugin, with its events.
- In a form on a Bootstrap 3 page the switch to the clock has the symbol `fa-clock-o`, as on a site.
- `data-datetimepicker-date-icon` and `data-datetimepicker-time-icon` on an element around a date field set its symbols.
- With two open calendars, and after `destroy()`, keys act as on a site.
- Date fields without a picker library: cancelling `adx:datetimepicker:change` keeps the old value, and a date that a page script writes to `event.date` of that event is stored, as with the picker.
- The clock of the date picker has the platform's titles, and three errors of the picker have the platform's texts.
- **Changed:** on a Bootstrap 5 site Mirage ignores `data-toggle`, `data-dismiss` and `data-target`, and `$(element).modal()` without a command does not show the modal, as online. Use the `data-bs-*` attributes and `modal('show')`.
- Scripts of a Bootstrap 5 site can use the global `bootstrap` (`bootstrap.Modal`, `Tooltip`, `Offcanvas`, `Toast` and the others), and hear its events with `addEventListener`.
- Carousels, scrollspy, accordions and, on Bootstrap 3, affix work in Mirage.
- Popovers and tooltips of Bootstrap 3 pages look and behave as the original; before, the box had no visible
  style.
- Tooltips marked with `data-toggle="tooltip"` on a Bootstrap 3 site, or `data-bs-toggle="tooltip"` on a Bootstrap 5 site, open without a script of the page, on the right of their element, as on a site.
- Tooltips and popovers of a Bootstrap 5 site have the platform's markup and place, and the look of the site's stylesheet.
- The search page (`~/Pages/Search.aspx`) of a site with the standard data model shows the site's faceted search templates, filled by local search: results, record types and pages. The setting `observed.searchPage` (`keyword` or `summary`) names the search page that your site has.
- The search page follows `Search/EnableGenerativeAI` `false`. It writes the faceted template before the document type. Without that template, or with `Search/FacetedView` `false`, it shows a result list.
- The search filter of a site's header works in Mirage: it opens, takes a choice and keeps the one from the address.
- Search on an enhanced site finds the web pages of the site, with the counts, the record type and the modified date facets of the hosted service. Pages that the visitor may not open stay out of results and counts.
- The search service answers a missing page token, a disabled search, an empty query and an environment without Dataverse search as the hosted service does.
- The search suggestion service answers that suggestions are disabled, as recorded.
- The search summary stream ends with the whole answer and `data: [DONE]`.
- Declare `dataModel: standard` and the web files of that portal answer as recorded standard sites do: they have a
  `Last-Modified`, the time of the exported file, answer `If-Modified-Since` and `If-None-Match` by the recorded
  rules (a quoted ETag, `W/` or `*` no longer answers 304), and every type has `charset=utf-8`. An edited file
  is always sent again to a browser that holds the former one. Without a declaration, and with the enhanced
  data model, only the charset of stylesheets changes. `observed.webFileLastModified` and
  `observed.webFileMimeCharset` override each default.
- A stylesheet web file is served as `text/css; charset=utf-8`, and image and `application/octet-stream` web
  files no longer send `Vary: Accept-Encoding`, as hosted sites do.
- With a content delivery network observed, a cached web file is sent with the modification date of the cached bytes.
- The documentation lists the [page shell](../mirage/docs/platform-resources.md) elements Mirage renders, and
  what a page without the website header and footer lacks.
- Pages define the platform's globals `isPortalUserLoggedIn`, `DisableCkEditor`, `CSPSettings` and others ahead of the site's scripts.
- The local page script handles active menu entries, dates in `time` elements, the message after a redirect, Escape and the focus of dialogs as the platform's does.
- Page scripts can use the platform's Datejs calls, `jQuery.cookie`, `$.fn.pagination` and jQuery Form (`ajaxSubmit`, `ajaxForm`).
- A custom script or template that closes its own script element no longer shows Mirage's source map as text on the page.
- The local form stylesheet no longer overrides a site's own classes, for example the arrow of a styled dropdown. The required marker is red, also a star that page script adds to a field's validators, and a required subgrid heading shows one asterisk.
- Pages without a captured platform stylesheet are laid out closer to the hosted ones: loading messages, selected records, file fields, notes, multistep progress and narrow screens.
- The stand-in stylesheets match the recorded platform styles for progress bars, read-only fields, dialogs, tabs, search results and menus. On Bootstrap 3 the platform's hover rule for menu entries wins over a weaker padding rule of the site, such as one for `.dropdown-menu a`, as online.
- On Bootstrap 5, page sections keep their container width, and default buttons, add-ons, headings and labels have the platform's look.
- Without a captured shell, generated forms keep the platform's space after each section, put a check box on
  the line of its label, and lay out radio buttons, section titles and the actions row as the platform
  stylesheet does.
- Bootstrap 3 sites without captured styles draw platform icons with the Glyphicons font, as hosted sites do.
  Selecting a row in a lookup dialog no longer shifts its columns, lookup dialogs and quick views have the
  hosted sizes, and the selected state of a grid row is on its check box, not on the row.
- Every icon name of the platform's Bootstrap 3 stylesheet shows its character.
- The read-only form fallback styles no longer override a portal style rule of two classes, except on a control of a `.crmEntityFormView` with the class `readonly` or with both attributes `readonly` and `disabled` ([fallback styles](../mirage/docs/platform-resources.md#fallback-styles)).
- The stand-in stylesheet gives text boxes, errors and messages the portal's colours, and on Bootstrap 5 also text, titles and links.
- Trace filters no longer accept kind `webhook`, and module `webhooks` no longer matches Service Bus deliveries; use kind `servicebus` or module `messaging` for those.
- [Tracing](../mirage/docs/tracing.md) labels sends as `servicebus`, `eventhub` or `eventgrid` under `messaging`.
  Trace watch and stored queries accept the same ID prefixes.
- Flow runs and waits show local dates beside times. Checkboxes stay beside their labels on Time and Activity.
- A running tenant clock now reports the same offset in each organization, including previews.
- The local identity provider's persona chooser no longer opens a group to an empty list. A group cut by the
  page says how many personas it lists ("16 of 26") and links to all of them; with JavaScript, opening the
  group loads them in place. Pinning a persona keeps the open groups and the keyboard focus.
- A list that a page control renders on a Bootstrap 3 site scrolls sideways in a narrow window, as on a hosted site. The
  site setting `Grid/MobileView/EnableHorizontalScroll` with the value `false` folds its rows. Before, the rows always
  folded.
- A list filter on a many-to-many relationship shows its name and its options and finds the related rows. Before, the
  group had no name and no options.
- A form with the standard Connections subgrid, or with a subgrid of an activity table that no source declares, is shown.
  Before, the whole page answered 501. The connection relationships of a table are derived when the sources hold the
  `connection` table.
- Table definitions answer `IsConnectionsEnabled` as the exported Solution states it, and true for the standard tables
  that have connections. Updates, exports and imports of a table keep the value.

### Lense and Setup

- New rule `PP-API-006` (warning) in [static analysis](static-analysis.md): page code that reads or writes a
  column that `Webapi/<table>/fields` does not name. The finding gives the correction entry for the local
  run, or names the correction that already covers it. `analyze --deployment-profile <id>` selects the
  profile whose settings count. The rule is in the default set, so `analyze --fail-on warning` can fail on a
  project that passed before.
- A deployment profile settings file that cannot be read now makes the analysis incomplete, which fails a gated run.
- The static analysis finds more literal credentials: `DV-ENV-001` recognises more names (`AppKey`, `appsec`, `SasKey`, `Pwd`) and credentials by their form (an address with a signature or key, a connection string, a token, a private key), judges a default value when the value row has no value or replaces it, and reads the settings files of deployment profiles. `FLOW-SEC-002` reads HTTP queries, bodies and authentication, child-flow inputs, connector parameters and flow variables, with lists, nested members and JSON text. The new `FLOW-SEC-005` reports flow parameter defaults, tracked properties and connection references. The findings name the place and the form, never the value. Existing projects can get new warnings; the count of an accepted finding may need an update.
- `PP-API-006` no longer marks a request as not reachable when it runs as an object is made, such as `{ totals: fetch(url) }`. Such findings count for `--fail-on`.
- `PP-API-006` compares the whole corrected request with the whole corrected field list. A correction that removes another needed column, or corrected code that asks for another unlisted one, no longer counts as `Corrected locally`: the finding stays open and counts for `analyze --fail-on warning`.
- `PP-API-006` compares with the whole corrected site: `enabled`, `UseFieldsFromView`, switched and added settings count. A list corrected to `*` no longer counts as a correction of reads, which the local run refuses: the finding stays open and counts for `analyze --fail-on warning`.
- `PP-API-006` reports written names (`@odata.bind`, body, `$ref`) when the list has only `_x_value`, and a letter case that is wrong only in the selected deployment profile. These findings count for `analyze --fail-on warning` too.
- `PP-API-006` marks findings in code that nothing uses, and `--fail-on` leaves them out unless
  `--fail-on-unreachable` is given.
- `PP-API-006` gives one finding for each table, with all columns, relationships and requests, and one
  suggested correction.
- `PP-API-006` no longer reports a Web API address that page code only sends as data, to a cloud flow or to another address, also when a content snippet holds it. `coverage.webApiFields.sentAsData` counts the second kind.
- `PP-API-006` marks code as not reachable also when a message in some script ends with the first letters of a function's name. Only a text that looks a member up or is called counts as a composed name.
- `PP-API-006` counts `$apply`, options built at run time and addresses with a host as not compared.
- The `requests` of a `PP-API-006` finding in JSON have `methods`.
- `PP-API-006` and `PP-API-005` check writes to custom activities against the table's own field list.
- `PP-API-005` compares a bound navigation property only with the field list of the table that its request
  addresses. `DV-ENV-001` reads whole words of a variable's name: `x_Secretariat` is no secret, and
  `x_GraphToken` or `x_StorageAccountKey` is one. `DV-SOLUTION-001` no longer reports a Solution version of two
  or three parts, as recorded; it still reports one part, five or more parts and text.
- `PP-API-005` also reads bound names that are put together from literals and constants.
- An object read as `r?.[key]` no longer makes its entries "not reachable".
- Code that nothing uses: a helper such as `pick(urls, 'names')` reads one entry and no longer hides the unused ones.
- `DV-ENV-001` no longer reports Key Vault references, placeholders that hold a name, masked values and switches.
- `DV-ENV-001` also reads the value files that lie beside those of a deployment profile, such as the values of an environment without a profile.
- `DV-ENV-001`, `FLOW-SEC-002` and `FLOW-SEC-005` also report a key that a JSON value holds under a member `code`, `key`, `sig` or `signature`, when the value has the form of a key: base64 with capitals, small letters and digits, at least 32 characters, or 20 beside a member that holds an address. Country and status codes, identifiers, versions and names stay unreported.
- `DV-ENV-001`, `FLOW-SEC-002` and `FLOW-SEC-005` recognise a generated key by one form in members, name and value pairs and query parameters, also when it is hexadecimal or percent-encoded. A GUID counts under names such as `access_token` and `client_secret`. Ordinary values such as `?code=ORDER-STATUS-CHANGED-2` and the GUIDs and ordinary values of paging tokens are no findings any more. The count of an accepted finding may need an update.
- `analyze` and `lense doctor` take `--fail-on-rule <id>[,<id>]`, and a site takes `analysis.failOnRules`: open findings of these rules fail the run whatever `--fail-on` is. `mirage preflight` takes `--fail-on-rule` for its own finding codes.
- `analyze` no longer reports INCOMPLETE for an exported site setting that has no value.
- `mirage.acceptedFindings` lists known findings of `analyze`, `lense doctor`, `mirage inspect` and
  `mirage preflight` with a reason, a defect and an expiry date. They stay visible and pass a strict gate; an
  entry that is no longer needed fails it. `lense doctor --strict` also fails for a source checkout on another branch, for a deployment profile that is not compared and for a stale accepted finding.
- An accepted finding covers one finding only, not a second one about another record, field or flow.
- An accepted `PP-API-006` finding lists the requests that it accepts (`resource` and `requests`). A new request, column or relationship opens the finding again (`ACCEPTED_FINDING_CHANGED`). An entry without `requests` accepts nothing, and `ACCEPTED_FINDING_BROAD` shows the lines to write.
- An accepted `PP-API-006` entry that lists the same request twice, or two requests that one file can match, is refused with the line to correct; the order of the listed requests no longer changes the result.
- `analyze`, `mirage inspect` and `mirage compare-profiles` with `--project` use the accepted findings,
  corrections and deployment profiles that the project file inherits from its catalogue site, as a check of the
  site does; `lense doctor` does so for a linked standalone project, and `mirage inspect` applies accepted
  findings to a Dataverse API or model-driven project. `corrections: null` and `acceptedFindings: null` leave
  the inherited ones out.
- `analyze --all --summary` names a missing accepted-findings file instead of failing with an internal error.
- `doctor --strict` judges accepted findings of deployment profiles the same with and without `--lint-profiles`.
- `liquid-inventory`, `webapi-inventory` and `query-inventory` read a site with its default deployment
  profile and its corrections, so their numbers can change; `--bare` reads the export alone. `query-inventory`
  accepts `--site`.
- `webapi-inventory`, `liquid-inventory` and `query-inventory` say which deployment profile they read and
  take `--deployment-profile`.
- `lense doctor --strict --settings --deployment-profile <name>` judges the named profile. A run that passed before can fail now.
- `lense doctor`, `init --check` and Setup report an environment that names a deployment profile nobody declares (`ENVIRONMENT_PROFILE_UNDECLARED`). `doctor --strict` fails on it. Add the profile to `deploymentProfiles`, or correct the name in the environment.
- `lense doctor --settings` shows for each Mirage setting of a site its value, the source that controls it, and what applies without the declaration. `--deployment-profile <id>` reports another configured profile.
- `lense doctor --settings` shows the values in force, and what applies without a declaration, across the shared file, the personal file, organizations, `defaults` and linked projects. A value that replaces another layer is no longer called redundant.
- `lense doctor --settings` resolves and checks the whole configuration without each declaration. It names every setting that then acts differently, and says to keep a declaration without which a start refuses the configuration.
- `lense doctor --settings` shows a `null` that hides an inherited value, and what returns when you remove it.
- `lense doctor --settings` shows the value in force beside a declared value that is not used.
- `lense doctor --settings` lists settings and `platform` values that change nothing at run time apart from the others.
- `lense doctor --settings --deployment-profile <id>` reports the observed values, platform facts and findings of that profile.
- `lense doctor --settings` no longer says to keep a line when another line is the reason that a start is refused.
- Doctor, Setup and `mirage inspect` use the portal and the settings that a start of the site uses when a project file is linked. Doctor reports a missing corrections file of that portal, and inspect keeps a linked standalone project.
- `paqvilo lense doctor` and `paqvilo mirage inspect` name the .NET SDK of a site that needs one. Doctor warns when it is missing.
- `paqvilo init --check` and `--ready` report a VS Code background task whose `endsPattern` or
  `beginsPattern` cannot match what `lense dev`, `lense model-driven dev` or `mirage dev` print. A task that
  waits for the start-up sentence instead of the `PAQVILO READY` line is an unfinished item; `paqvilo init`
  writes the stable pattern.
- `lense dev`, `lense model-driven dev` and `mirage dev` print a documented ready line,
  `PAQVILO READY <tool> <origin>`; generated VS Code tasks wait for it.
- Setup does not restart a preview that did not record its start options. Use Stop, then Start, once.
- Setup shows the authorization model and the Bootstrap version with their sources, and warns about a declaration that the website export contradicts. Setup saves a Bootstrap version as a number; before, saving it under **All settings** was refused.
- Setup shows warnings that leave the configuration ready, such as the one about an environment that names an undeclared deployment profile.
- Setup's data model has two separate choices: **Inherited** uses the value of `defaults`, the organization or the shared file, and **Not declared** hides it.
- Setup saves again when public visibility comes from an organization, `defaults` or a parent profile.
- Setup preserves the startup profile and explicit Dataverse port settings on restart. If you remove the
  active profile, Setup leaves the preview running until you choose to stop it.
- Setup and `mirage status` ask for a restart when the origin of the environment changed, and no longer when only a parent profile was renamed.
- Setup no longer asks for a restart after a change of `browser` or of a startup profile the preview does not use.
- Setup names a deployment profile as a change only when its values change how the site answers.
- A late page event can no longer extend an expired browser startup. Setup finishes a preview command
  when the command exits even if another process keeps its output open.
- Switching portals cancels a pending persona choice. Closing a tab removes its pending sign-in listeners.
- The Lense panel reads a Mirage only through its current administration routes, like `mirage status` and `mirage stop`.
- `lense list --json` reports the browser profile kind `toolkit` instead of `legacy` or `named`.
- X-ray in front of Mirage names the basic form or multistep form of a field in a dialog frame from Mirage's own render
  record, on Bootstrap 3 and Bootstrap 5 pages. Hosted portals are read as before.
- X-ray no longer takes the empty ID in a form's layout for another form: fields of a form bound to the page or opened
  in a dialog show their form, without the false line that address and markup point to different components.
- X-ray in front of Mirage names the FormXml of the rendered multistep step when several steps use the same table.

### Project configuration

- **Removed settings (action needed).** Mirage no longer has 38 `observed` settings, because no recorded site answers in two ways. A configuration that still states one is refused, and the message names each line to delete. The list is in the configuration guide, [Settings that were removed](configuration.md#settings-that-were-removed). `contactScopeUnboundCreate: contact-required` and `webApiWriteResponse: local` are gone too.
- A Mirage project file no longer accepts `catalogue`; rename the key to `extends`. The error names the key to use.
- Declare `authorizationModel` and `bootstrapVersion` beside `dataModel`, for each catalogue site or project
  portal, when the export does not record them: one portal can use the standard data model and Bootstrap 3 and
  another the enhanced data model, enhanced authorization and Bootstrap 5. A declaration that the export
  contradicts is ignored with a warning, and an explicit `observed` setting still wins. `mirage inspect`,
  `mirage preflight`, `lense doctor` and Runtime state show the three facts of a portal and where each comes
  from.
- A declared or exported data model selects the
  [defaults that follow it](configuration.md#what-the-platform-facts-select). The reports list the selected
  settings and the `observed` values that replace them. PAC writes the same keys for both data models, so
  `mirage inspect`, `mirage preflight` and `lense doctor` say with `DATA_MODEL_NOT_DECLARED` when the model is
  neither exported nor declared, name the defaults that are not applied, the line to add and where to look
  the model up. Setup asks for the data model when you add a website, and shows the defaults in force for each
  site.
- `OBSERVED_VALUE_REDUNDANT` also names a `bootstrapStylesheet` that the export already gives, and each
  entry of `observed.headers` that a site setting or a default decides. The
  [configuration guide](configuration.md) says for `gridDisableSorting`, `odataGlobalGrantParentPaths`,
  `bootstrapStylesheet`, `webApiRequestBody` and `headers` what is recorded, what is unknown and how to
  check your own site.
- New information finding `OBSERVED_VALUE_NOT_USED`: an `observed` value that has no effect with the authorization model of the site.
- `mirage inspect` and the state of a running portal also report observed values that the export makes unnecessary (`OBSERVED_VALUE_REDUNDANT`) or that have no effect on this site (`OBSERVED_VALUE_NOT_USED`), as `mirage preflight`, `lense doctor` and the diagnostics of the running portal do.
- Doctor, preflight and inspect no longer call `siteVisibility: public` redundant while another deployment profile needs it, and name the other profiles to check before you delete a header or stylesheet value that the export already gives.
- The reports name the default of `searchPage` as inferred from the data model, with the evidence (`platformFacts.*.infers`).
- `footerSpacing: true` is no longer reported as a setting without effect.
- `observed.profiles.<deployment profile>` holds observed settings of one profile. They lie over those of
  the site, and a profile that extends another takes its values too. `inspect`, `preflight`, `doctor`, Setup
  and `/_sim/` show them. A switch in `/_sim/` to a profile with other values asks for a restart.
- Rules between two `observed` settings are checked on the merged values of a deployment profile, so a profile can take one of them from its parent or from the site. A profile that differs only in `observed` values needs no file: `dev: {}`.
- Standalone runtimes apply the `observed` settings of the site and its deployment profile, and the Dataverse answers that data packs register. `Xrm.WebApi` in a model-driven app answers with the same values as the Dataverse Web API, on every host.
- After a switch of the deployment profile, the answer and the administration page say why a restart is needed and for which settings. Values that change nothing, or only state what the data model or the export already gives, no longer ask for one.
- A catalogue that writes `observed` under an environment is told the deployment-profile key to use instead.
- Lense and the hosted comparison accept a deployment profile that only `deploymentProfiles` declares, in any letter case.
- An operation or environment variable that a later layer or profile names in other letter case, or an ID with or without braces, now replaces the earlier value. Before, the earlier one could stay in force.
- A [deployment profile](../mirage/docs/deployment-profiles.md) can take the files of another with
  `extends`; `null` drops those of one section.
- `paqvilo mirage compare-profiles` shows what each deployment profile gives for every key, and where they
  drift apart. `deploymentProfiles.differs` lists the differences that are meant. `--suggest dev=test` drafts
  corrections, without values of Secret variables, short hidden values or addresses that carry a credential.
  `lense doctor --mirage` prints the number of unexplained differences.
- `mirage inspect` lists `profileChanges`, the records that the deployment profile changes, and has
  `profileComparison`. `DEPLOYMENT_PROFILE_TARGET_UNRESOLVED` now has the severity error, and names the
  record and the file.
- A key in `deploymentProfiles.differs` explains other values only. A variable that a profile lacks is still
  reported as `PROFILE_VARIABLE_MISSING`; write `{ key: shop_DebugUser, orMissing: true }` where the absence is
  meant.
- `deploymentProfiles.differs` takes patterns such as `shop_*Url`, and the list of a site extends that of the
  defaults; `{ replace: [...] }` names the only ones.
- `inspect` and `doctor --mirage` compare deployment profiles that a module computes, and report a profile
  that cannot be compared as `PROFILE_NOT_COMPARED`.
- `mirage inspect`, `preflight` and `compare-profiles` name each declared environment variable and connection
  reference without a value, per profile, with what reads it.
- The notice for an environment variable or connection reference without a definition names the plug-in sources
  and server logic that read it (`readByKind`), lists places that only name it, such as an unused constant or
  a plug-in assembly (`namedIn`), and is a warning only when something is shown to read the name.
- A deployment profile that changes only the `path` of a plug-in source keeps the `root` of the profile it extends.
- `expectedBranch` of an environment or a deployment profile: `lense doctor`, `mirage inspect` and
  `mirage preflight` warn when a source checkout is on another branch, and `mirage compare-profiles` shows it.
- In a linked worktree, a missing source names its path in the main checkout; `worktreeSources: main-checkout`
  uses it.
- `mirage inspect`, `lense doctor` and `mirage compare-profiles` apply `dataModel`, `authorizationModel`
  and `bootstrapVersion` of a catalogue site that links a project, as the runtime does.
- `mirage inspect` and `preflight` read the corrections, deployment profiles and `observed` of a catalogue site
  that links a project.
- `preflight`, `corrections`, `bootstrap-report`, `plugins` and `capture-web-files` with `--site` read the
  project file that the site links. A preflight can now fail on that file.
- `corrections: all`, `faithful` or `none` in a catalogue, project or portal stops the start with a message
  that names `--corrections`. Until now it left out every configured correction without a word.
- A `replace` correction on a list of roles, a number or a flag is refused with `source-changed`; it turned the
  list into text before. Use `include` and `exclude` for roles, and `set` for a number or a flag.
- `mirage corrections`: every link in a `create` entry must be the ID of a record that the run has. A name, or an unknown ID, is now `target-missing` and fails `--check`; the message shows the IDs of the records with that name.
- Corrections: `*` is a wildcard only as the whole value. `include` and `exclude` now work on `x_name,*`; an `exclude` that would leave only `*` is refused.
- `changesAccess: true` is needed for every correction after which a record says something else about access,
  also through a rename, a file, a moved page or file, a site marker or an environment variable. A corrections
  file without it stops the start. The [corrections guide](../mirage/docs/corrections.md) says what is not
  detected.
- New [corrections](../mirage/docs/corrections.md): declare a local fix of the exported portal as a guarded
  entry with a reason, in a file that the `corrections` setting names. Mirage applies it in memory after the
  deployment profile and reports when the source no longer needs it. Nothing is written to the portal
  sources, and Lense applies none on a hosted site.
- `paqvilo mirage corrections` lists the entries with their status, checks them for every profile
  (`--check`) and writes a report for the owners of the portal (`--report`).
- `--corrections all|faithful|none` on `start`, `dev`, `serve`, `preflight`, `inspect` and `render-sweep`,
  also in startup profiles and `/_sim/`. `faithful` leaves out repairs of defects that the hosted site has
  too. Portal answers name the applied corrections in `x-sim-corrections`.
- Corrections can declare a column, an environment variable, a connection reference or a plug-in step that the
  export lacks, point a step at another type, and change a value inside a cloud flow. They can replace the text
  between two anchors, and add or remove single web roles of a record or contact and security roles of an
  application user.
- An environment-variable correction for your computer only can state `expect: any`, so one entry covers every
  deployment profile. `mirage corrections --check` reports an entry that expects the value of its own profile.
- `targets` lets one correction set or declare several environment variables, each with its own status.
- `optional: true` lets a correction name a file that not everybody has. Mirage warns while the file is missing.
- The files of `corrections` add up over the defaults, the organization, the site and your personal file.
  `{ replace: … }` names the only ones.
- A correction with `create` can add a web file without content, which `capture-web-files` then reads, the text of a page in one language, and several records of one name with `create.id`.
- `environmentVariables` can stand in a catalogue site as well as in a project file. The setting is part of the
  identity of a runtime, so a session that an earlier version started is not reused.
- `checkCorrections()` of `paqvilo/mirage` returns the result of `mirage corrections --check --json` without a
  runtime, and an editor can check a corrections file with `schemas/corrections.schema.json`.
- Findings and differences that an applied correction already resolves say so with its id. They stay visible
  and do not fail a check. `compare-profiles` and `compare-hosted` show the exact target that a correction
  takes.
- `corrections --report` masks values of environment variables that look like secrets.
- Local pages with corrections and live data keep `x-sim-corrections` and give the warning
  `CORRECTIONS_WITH_LIVE_DATA`.
- Captures have a new format: take those of `capture-configuration` and `capture-data` again.
- The IDs of drafted entries are longer, so make earlier drafts again.
- After `hash.key` was replaced, secrets of older captures are `not readable` instead of different.
- A capture is used only for the site, environment, portal address and website it was taken from. After a change of one of them, `compare-hosted`, `compare-data` and `lense doctor` ask for a new capture.
- `capture-configuration` and `capture-data` check the address of the website before they read anything else. When the site has an environment marked `caution: true`, a website with any other address than that of the selected environment is refused.
- `capture-configuration` and `capture-data` refuse a `--website` that has neither the ID in the export nor the address of the environment.
- The refusal of a website with another address names the address to configure.
- `paqvilo mirage capture-configuration` reads the settings, texts, permissions and variables of a hosted site,
  with GET requests only and without storing a secret. It refuses an environment with `caution: true`.
- `capture-configuration` keeps more platform settings readable: column lists with an empty place, search filters with platform tables, the default notes filter and common allowed header names.
- A capture of a hosted site keeps the value of a variable or a site setting as text only when a page prints
  it for every visitor or its form is harmless. A check such as `!= blank`, a comment, a long number, or an
  address with a generated host or path does not count. Every other value is a keyed hash, still compared, and
  named by the capture.
  `mirage.plainValues` lists the names that you reviewed as no secret.
- `capture-configuration`, `compare-hosted` and `compare-profiles` treat a value as a secret when it is used as
  one, whatever its name is, and keep only a keyed hash of it. `compare-hosted` counts a difference as corrected
  only when a correction is applied and gives the hosted value; otherwise the finding names the correction in
  `unrepaired`.
- `capture-configuration` and `compare-hosted` read the web roles of page rules and website access in the standard data model too, compare website access, and report one that only the export has.
- A page rule or website access of an enhanced site whose content names no web role has none, as on the hosted site. `compare-hosted` reports roles that only the export has, and the draft creates such a record with an empty list.
- In the standard data model, `compare-hosted` says `not readable` for a web role that the hosted record seems to lack when the signed-in person may not read every web role.
- A page, file, template or permission is no longer treated as a secret because of its name, such as a page called "Reset password".
- `capture-configuration` and `compare-hosted` keep a `Webapi/<table>/fields` list with capital letters readable when the sources use or declare those names, such as the navigation property `x_Customer`.
- When `capture-configuration` cannot read records because the person may not read a table that they link to, such as the web roles of a page rule, the reason names that table.
- `paqvilo mirage compare-hosted` shows where a deployment profile differs from its hosted environment, drafts
  corrections to review (`--draft`), and writes a list for the owner of the profile (`--report`).
  `paqvilo lense doctor --mirage` shows the age of each capture and the number of differences.
  For a site without deployment profiles it compares the export itself. A site setting without a value on the
  hosted site is no difference when it is empty or absent in the export, and the files of `--draft` and
  `--report` leave out texts that repeat a hidden value of the export.
- `compare-hosted` names a record that the hosted site has twice (`HOSTED_RECORD_TWICE`) and no longer drafts the second one as new. It shows the changed lines of a text, and its draft changes only those lines with `replace` where that is enough. It treats `true` and `True` as equal in settings that the platform reads, and lists texts of a root page that its content page replaces as `HOSTED_VALUE_NOT_SHOWN`.
- When the capture lacks a record, also the last one of its kind, `compare-hosted` says that it is gone only if the person may read every record of that kind. A correction that relies on it is then `contradicted`. Otherwise the record is `not readable`, and no draft switches it off. `capture-configuration` names the kinds that can be partial.
- A variable whose value the person may not read is no longer compared with its default.
- A link, such as the page of a site marker, is equal when both sides name the same record, also with another ID. A draft no longer names a record that the export lacks.
- Corrections that `compare-hosted` and `compare-profiles` suggest name a record by its ID when another exported record, also an inactive one, has its name.
- `compare-hosted` picks the active web role of a name, as a run does.
- "No longer different" names an entry only when its record and field were compared and are equal.
- `compare-hosted --draft` now also writes corrections for web roles, table permissions, pages, web files, page rules and website access that only the hosted site has, in the order in which they depend on each other. `--report` lists them by kind with what each one gives.
- `compare-hosted --draft` no longer mixes two environments with one profile in a file; it asks for a draft for each.
- A drafted entry that would be wrong for a profile that extends its own is left out, and one that also applies to a profile that was not compared says so.
- Drafted entries for a profile file that only the export has name that profile. When the site configures other profiles, the draft is refused until this one is added.
- A draft made again names the kept entries whose change is no longer the one it would write.
- `paqvilo mirage capture-data` reads the rows of declared tables from a hosted environment, with GET requests
  only and the same refusal of `caution: true` environments. The new setting `hostedData` declares the tables,
  their columns, a filter and a row limit; a column whose name marks a secret is refused unless
  `reviewedColumns` or `plainColumns` names it after a review, a value that looks like a secret or belongs to a row named like one
  is not taken and is listed, and tables and columns about people, also those for e-mail addresses and phone
  numbers, need `personalData: true`. The rows go to a dataset file that a start applies without a data
  pack; local rows win, and `--refresh-dataset` takes new ones.
- `capture-data` leaves out only the table that is above its `limit`, says how large it is, and captures the others; `limit` can now be up to 50,000.
- `capture-data` no longer leaves values out of a row because its name contains a word such as "Turkey" or "PASS". It now also recognises private keys and web tokens, and counts what it left out by table and column.
- `hostedData` tables accept `plainColumns`: columns whose values are plain text, whatever a name says. A value with the form of a credential is still left out.
- `capture-data` reads tables whose definition writes the set name with capitals, such as some link tables, and accepts table and column names with capitals.
- `paqvilo mirage compare-data` shows how the declared rows differ from the local dataset, writes the dataset
  (`--draft`) and a list for the owner (`--report`), and drafts corrections for only the content snippets,
  settings, markers and templates that you name (`--draft-corrections`). A startup profile can name a dataset
  in a JSON file with `{ id, file }`.
- `compare-data` reports a dataset that the capture lacks as an error, and `--draft` no longer calls a file up to date that was not compared or does not exist.
- `compare-data --draft` no longer changes the file of a dataset when the capture has nothing of it, for example after the dataset was renamed and a table dropped.
- `compare-data` reports a declared column that the file lacks also when the hosted value is empty, checks presets and datasets as each start uses them, and reports `DATASET_COLUMNS_LOST` without a preset too.
- `compare-data --draft-corrections` also creates the new records that a declared record needs. Drafts keep a text `[]` and write a text `any` in a form that the corrections accept.
- `compare-data --draft` refuses a dataset file in which anything was edited, and writes no file when one of them is refused.
- `compare-hosted` and `compare-data` check each correction with `purpose: matches-live` against the capture and report `HOSTED_CORRECTION_CONTRADICTED` when the hosted site says otherwise. Variables created by a correction, and corrections for a profile that only the export has, are resolved for that profile.
- A correction with `purpose: matches-live` is no longer confirmed by a value that another correction made, and a list with `*` beside other names no longer counts as naming everything.
- `mirage compare-hosted` and `mirage compare-data` take `--fail-on-rule CODE[,CODE]`: `--fail-on-rule HOSTED_CORRECTION_CONTRADICTED` fails only when a correction no longer matches the hosted site. The default exit codes stay.
- `compare-data` and `compare-hosted` no longer pass `--fail-on` or `--fail-on-rule` when nothing could be read; without a gate they exit with 1 too.
- `capture-web-files` keeps the files of an `http` and an `https` address apart and serves a capture only with its recorded content. A capture that was overwritten is listed as missing: run the command again.
- `paqvilo mirage capture-web-files` copies web files that an export lists without content from the reference
  site into the ignored local state, and Mirage serves them.
- `capture-web-files` lists and fills web files of 0 bytes.
- `mirage capture-web-files`: a file whose content a correction supplies stays in the list as `supplied`, with that correction, and `--refresh` says whether the hosted file is `unchanged` or `differs`.
- `capture-web-files --refresh` and corrections compare the content of a web file byte for byte unless its extension or `mimetype` is a text type. Line ends were ignored in binary files too.
- `paqvilo mirage local-resources list` turns the external URLs that confinement blocked into
  `localResources` entries; `fetch` downloads a chosen one with its SHA-256. It refuses a folder in the
  portal source or a Solution, and writes through no link that leads out of its folder.
- `local-resources fetch --missing` downloads every file that `localResources` names and that is not there,
  for example after a clone.
- `mirage local-resources fetch` refuses a folder inside the source of any portal of a shared organization.
- Mirage does not reuse a runtime whose record has no settings. Stop the old runtime with `paqvilo mirage stop`, then start again.
- `mirage status` and `mirage stop` use only the current administration routes. Stop a runtime of a much older release with that release.
- `mirage start` no longer reuses a running Mirage after a change of any setting that it reads, in a shared organization of any of its portals. Before, a changed `observed` value, `compat`, `head`, data pack list, origin or parent of a deployment profile could keep the old behaviour. Another name for a parent profile with the same values needs no restart.
- A start that names the environment a running Mirage took by default reuses it; one that names another does not.
- A runtime record that does not say whether `--site` was given is selected with `--project`.
- `mirage stop --port` exits 2 and names the runtime when a Mirage still answers on that port that the other
  options do not select (`MIRAGE_STOP_PORT_IN_USE`).
- A command no longer overwrites a file that it reads, also through a link and when only the linked project names the file: it refuses the output and names the path or the option. `render`, `render-sweep`, `portal-matrix`, `liquid-inventory`, `bootstrap-report`, `corrections`, `compare-hosted`, `compare-data`, `baseline-suite`, `parity-suite`, `local-resources`, `mirage data` and `lense model-driven dev` keep the files of their options and of the configuration, with its personal files and signing keys; `reference-parity` keeps its plan, `liquid-conformance` its suite and rules, and `dataverse plan` its manifest with the XML files that it names. `mirage start`, `serve`, `render` and `reset` refuse a state file that is a file of the configuration. `local-resources fetch --refresh` replaces only a recorded download, and `mirage init --force` only a Mirage project file. The exception is `dataverse export --unpack`, which updates the files of its folder.
- `mirage inspect` and `mirage preflight` take `--fail-on none|error|warning|hint`, and
  `--deployment-profile <id>` to read a site with any of its configured deployment profiles.
  `preflight --strict` fails on requirements, never on findings; the help now says so.
- `mirage preflight --profile` applies the profile for a standalone runtime too.
- With `--json`, the Mirage commands added in this release print the error's own code, such as
  `caution_environment` or `unusable_capture`; earlier commands keep `MIRAGE_FAILED`
  ([codes](cli.md)).
- Help for `--profile` distinguishes a startup profile from a data generation or scaffold profile.
  The [TypeScript guide](public-api.md) explains when to include Node types.
- A catalogue site can declare [companion services](../mirage/docs/data-packs.md#companion-services) under
  `mirage.companionServices`. A profile can replace that list or set it to `[]`.
- Companion services: `browserAccess: true` lets confined portal pages call a service, also on a port that
  Mirage chooses. `${portalOrigin}`, `${paqviloCli}` and `${paqviloNode}` are placeholders in their
  settings. `serviceClient: true` lets a .NET program connect to the local Dataverse API with an unchanged
  `new ServiceClient("AuthType=ClientSecret;...")`; it needs no certificate, proxy or administrator rights,
  and MSAL's authority check stays on your computer. A companion with `outbound: loopback-only` can compile
  C#; notes of .NET processes are only in the diagnostics. On macOS and Linux a companion finds .NET in
  `~/.dotnet` and the other standard folders, and `DOTNET_ROOT` with an SDK wins over `PATH` for a bare
  `dotnet`.
- `createSimulator` takes `companionOverrides`, which changes the variables, arguments and some other
  settings of a declared companion service for one run, and `pluginRules`, which switches declarative rules
  for one run. `loadCompanionServices` returns the companion services that a configuration starts, without
  starting them. `simulator.settle({ companions: true, timeoutMs })` waits until the runtime and its local
  Functions hosts are quiet together and names what is still busy at the limit.
- Companion services can name the .NET projects they need: declare them in `dotnetBuilds` and list them in
  `builds` of a companion service. `mirage start` and `dev` build what is missing or out of date, and a
  runtime refuses to launch a service with an old build (`COMPANION_BUILD_NOT_CURRENT`). New commands
  `paqvilo mirage dotnet-builds build` and `check`, and `buildDotnetProjects()` in `paqvilo/mirage`.
- A `preStart` command can declare `inputs` and `outputs`: it is skipped when nothing changed, and two starts
  do not run it twice. `passEnv` and `plainEnv` work as for companion services. The start and
  `mirage inspect` say what runs and why.
- A `preStart` input can be `{ sourceRoot: <path> }`, a path below the site's source checkout that follows
  each developer's checkout, `--repo` and `PAQVILO_REPO`. It takes a relative path only and never leads outside
  the folder it names.
- Values of `passEnv` are masked before they are written to the startup log, also when the start is killed.
- [mirage functions-host](../mirage/docs/azure-functions.md) takes `--cors`, `--cors-credentials` and
  `--cors-expose-headers`, keeps idle connections open, and with `--auth require` answers 401 to calls
  without a valid token of the local authority and passes the `X-MS-CLIENT-PRINCIPAL` headers.
  `--service-client ORIGIN` connects an Azure Functions project that you start yourself. Credentials beside the
  origin `*` start no host, from the options or from `Host.CORS` of the project. `/admin/drain`
  reports `invocations` and accepts any fraction in `timeoutSeconds`.
- `POST /admin/drain` of the local Functions host ends at `timeoutSeconds`, also while it reads its messages. When they were not read once in time, the 504 has no `entities`. `timeoutSeconds=0` reads once.
- [createSimulator](public-api.md) chooses free Dataverse and Azure ports when loading a configuration.
  Pass the desired ports in the call to pin them. The CLI continues to use configured ports.
  A call that passes only some Dataverse settings, such as `dataverse: { port: 9001 }`, keeps the other
  configured ones, such as applications; a call with only `providers.azureEndpoints` keeps the other provider
  settings. Lists and `null` still replace.
- `createSimulator({ config, site, companionServices })` replaces the companion services of a portal site and its startup profile. An empty list starts none; before, it had no effect.
- `loadCatalogue` and `loadProjectConfig` take `includeLocal: false` to read the committed configuration
  files without `*.local.yml`. `runtime.defaultApp` accepts an application's unique name as well as its
  GUID. `localResources` that only map files no longer switch off the confinement stand-ins; add
  `{ standIn: none }` to do that.
- An option given as `undefined` no longer removes configured provider settings.
- `simulator.status()` works for a Power Pages runtime too. The `x-sim-corrections` header stays within 2000
  characters and says how many ids it leaves out.
- `paqvilo/mirage` exports `keepIdleConnections(server)`, the keep-alive setting of Mirage's own listeners,
  for a server that a project runs beside it.
- `paqvilo/mirage` has `resolveObservedSettings()` and `readProfileCorrections()`: the observed settings in force for a deployment profile with the place of each value, and the corrections it selects with their files.
- `simulator.applyDataset(dataset)` adds a dataset to a running simulator, or replaces its data with
  `replace: true`.
- `createSimulator({ localOnly: true, enforcePermissions: true })` starts a copied state without live access and
  with table permissions enforced, and refuses later changes that contradict it.
- `simulator.applicationToken(appId, { resource })` returns an access token of a registered confidential
  application of the local authority, so a test needs no secret or client of its own.
- `simulator.settle()` takes `companions: { timeoutMs }`, a limit of the companion services' own; a
  `SettleTimeout` names the `side` that was waited for.
- `simulator.settle({ companions: { timeoutMs } })` without a `timeoutMs` of the call waits as long as the services' limit when that is over 60 seconds.
- `simulator.settle({ companions })` ends at its limit: it starts no request after it and cancels the open ones. A service that gives no answer until then is a `SettleTimeout`. So is an answer after the limit, also one that says that the service is idle, which was a success before, and work of the runtime that ends only after the limit; `SettleUnknown` is for a request that fails earlier.
- A failed acceptance flow and a `settle()` at its limit name the open portal requests, what each waits for, and the last five finished ones (`runtimeRequests`, `SettleTimeout.requests`, `GET /_sim/api/requests`).
- `settle({ timeout })` ends at its limit, also when the runtime or a page does not answer.
- `simulator.settle({ companions: true })` rejects with `SettleUnknown` when a companion service answers `/admin/drain` with a failure (5xx except 501, 403, 408, 429). It listed the service as `notDrainable` before. `notDrainable` now means that the service has no such endpoint.
- When `settle()` ends with an error of the runtime after the services' own limit ended, `error.cause` names
  the busy services.
- `pageCoverage()` and the acceptance report show which exported pages and web templates a run opened.
- `validateNativeNetworkBaseline` takes the address of a running runtime instead of an asset cache.
- New guides with tested examples: a [list of workarounds](project-extensions.md) that a test checks, and
  asynchronous [plug-in steps](../mirage/docs/dataverse-plugins.md) with a clock that the test moves.
- **Removed:** the `allowQuickViewReloads` option of acceptance flows and `observeContext`. Delete it from your flows and scripts; naming it is refused. To require that a page does not reload a quick view, assert that no `page-quick-view-reloaded` entry is listed.
- Mirage acceptance: a page script that changes the record or address of a quick view while it loads now passes by default, as on a hosted page, when the same frame then completes the last address. It does not matter how far the first load had come: no answer yet, or a 200 answer still arriving. Each given-up load is listed in `quickViewReplacements` as `page-quick-view-reloaded`.
- Acceptance runs accept a quick view whose iframe a page script moves while it loads
  (`page-quick-view-moved`), recognise a cancelled and repeated read whatever the spelling of its query, and
  match expected page errors on percent-encoded paths. Scripts that a page leaves behind by redirecting while it
  loads no longer fail a run or `observePageLifecycle`.
- Acceptance runs accept a quick view that a page script moved while it loaded also when the startup refresh then replaced it in its new frame.
- Acceptance runs accept a quick view that a page script loaded again at the same address while it was still loading, once that address completes with HTTP 200 in the same frame. The proof is listed in `quickViewReplacements` as `page-quick-view-loaded-again` and needs no option.
- Acceptance runs accept a quick view whose iframe a page script removes while it loads, also after it moved the iframe or loaded the address again, as hosted pages do. The flow lists each given-up load in `quickViewRemovals`. A project that wants no such removal asserts that the list is absent, or empty in an `observeContext` report. A flow that failed for this reason before now passes.
- Mirage acceptance: a page script that removes a quick view after the platform has replaced its first load no longer fails the flow.
- Acceptance: when a script removes several quick view iframes with the same address and adds fewer new ones, the loads it gave up are no longer accepted. One new frame proves one removed frame.
- A quick view that was loaded again with the same address is accepted only when its first load ended at that moment, as documented.
- A quick view proof explains only a request with exactly the same address, repeated parameters and `_` included.
- A saved file explains only the request that saved it. Another aborted request for the same address now fails the run.
- Live flows of `runAcceptance` keep every expected message, also when a correction is applied locally.
- Acceptance fails when the page coverage of a runtime cannot be read, instead of leaving it out of the report.
- `classifyNavigationObservations` takes the result of `observeContext` as a third argument and then lists the proven quick view loads as `quickViewReplacements` and `quickViewRemovals`, so a script with its own recorder needs no matching of its own.
- `observeContext`: the report after `close()` fails with `observationErrors` when something could not be removed from a page, and with `crashed` when a page crashes while the observation ends. Both were lost before. Read the verdict after `close()`.
- `result()` and `close()` of `observeContext` wait at most 15 seconds each, for pages, runtime and cleanup together.
- `observeContext` no longer passes when its only pages never left `about:blank`.
- Acceptance record steps can match an empty column (`empty`) and a lookup by its row (`lookups`), whatever
  keys the stored value has.
- An expected console message or page error of an [acceptance run](public-api.md) can have a `sourceGuard`.
  It applies only while the defect is in the portal sources; afterwards the report says that the allowance is
  no longer needed, and `strict: true` fails. `observeContext` accepts `sourceRoots` and `strict`.
- `runAcceptance({ corrections })` refuses a runtime with another choice, `parity-suite` refuses repaired
  defects, and an expected error can name `correctedBy`.
- `mirage render-sweep` gives every answer a class, such as `document`, `needs-input`, `empty` or
  `access-denied`, and lists the parameters that a page needs. A case can expect a class. A baseline entry
  can pin one per page and persona, and a change is shown as "was needs-input, now liquid-error".

## 1.0.0

Changes since 0.9.9. Read [Upgrading](#upgrading) before you change the version: several changes need an action.

### Upgrading

Use Node.js 26.13.1 or a newer 26.x release. An existing `^0.9.x` dependency will stay on that line until you
change the range. From the folder containing your project's `package.json`, run the following commands after the
1.0.0 package is published.

```sh
npm install --save-dev paqvilo@1
npx --no-install paqvilo doctor --setup --browser msedge
```

Use `--browser chrome` for Chrome. Commit the manifest and lockfile together. Check the intended export, environment
and profile in [Setup](setup.md) before starting a preview. If you use [Docker](docker.md), update any image tag
pinned to the old version. For a prerelease build, follow [branch packages](branch-packages.md).

State files of earlier releases open as they are. A state of 1 MiB or more, which most projects have, becomes a journal
with its first write, and earlier releases refuse that format with `StateVersion`. Reading, `mirage status`, `preflight`
and a failed start do not change the file. To be able to go back, copy the state file while Mirage is stopped, before
the first start with 1.0.0, and put the copy back before you start the earlier release. Data that you changed since is
not in it. This describes 1.0.0: from 1.0.1 on, a local state of an earlier version is refused and a new one is started
(see 1.0.1 above).

Then check the lists below for what your project uses.

#### Sources and data

- A Solution folder or ZIP that does not exist, cannot be read or is corrupt stops the start. Correct the path or remove
  it from `solutionRoots`. A readable one without a Solution starts with the warning `SOLUTION_ROOT_EMPTY`.
  `importSolutionData()` rejects with [the same code](../mirage/docs/bootstrap-and-sources.md); pass
  `{ allowUnreadableRoots: true }` to import the other roots.
- A damaged `solutioncomponents.yml` makes its Solution invalid, and a reload or export is refused. Before, every
  component of the repository was imported. Repair the file.
- The default `solutionOrder: derived` now keeps the listed order for Solutions that do not depend on each other, where
  it used the folder name. Check the order of `solutionRoots`, `solutions` or `--solution-root`, and list the Solution
  that should win last.
- An empty or damaged export file of a page access rule, column permission, publishing state or website language refuses
  the start or reload and names the file. Repair it, because the portal would otherwise open what the file protects.
- A portal file that is listed but cannot be read refuses the import with `PORTAL_SOURCE_READ_FAILED`. A running portal
  keeps its previous version. Make the file readable.
- A Secret environment variable with a plain default, value or override stops the start, also with a state that started
  before. `UpsertEnvironmentVariable` refuses it too. Use a
  [Key Vault secret reference](../mirage/docs/deployment-profiles.md#environment-variable-types-effective-values-and-secrets). For the older state, 1.0.1 changes this, see above.
- A site setting bound to an environment variable (`mspp_source` 1) no longer falls back to its static value. Give the
  variable a value in the Solution, a profile or the project.
- A web file with a Cloud Blob Address keeps its route without an exported attachment. With the storage route
  `portalWebFiles`, the address must be `<container>/<blob>` and names where the blob is read. Correct other addresses and
  [seed the blob under that key](../mirage/docs/storage-providers.md#portal-routes).
- `mirage data generate` with `--site`, `--config`, `--project` or `--source` imports the selected source. Fix or drop a
  selection that cannot be imported.
- A state kept with `presetMode: bootstrap` takes over changed pack rules at the next start. To keep your own version of
  a rule, edit it in `/_sim/`. The comparison runs a pack's `createOwned` preset factory once at a restart.
- A reset and a preset change bring back the startup preset, the datasets of the startup profile and the workflows,
  solutions, publishers and components of the sources. A test that expects only the imported sources, or an empty
  `workflow` or `solution` table, must change.
- A state import needs `tables`; other bodies answer 400 `InvalidRequest`. Use what `GET /_sim/api/state/export` answers.
- Several Solution layers that export one component count it once, so `lense list --json` and `mirage status` can report
  lower numbers. Update a script that compares them.
- Correct the declarative rule keys that the warning `RULE_KEY_UNKNOWN` names, for example `operation` to `operations`.
  Such a rule runs on create and update until then.
- The `platform` values of a project for auditing, plug-in trace logs and search apply, and win over the `organization`
  row. Remove a value if the row must decide.
- A preset that already has a `version` field with a string or a number is compared with the kept state. Raise it only when
  the data of the preset changes.
- `--state` and `stateFile` do not overwrite other JSON than a state. Name a file that does not exist; `{}` stays an empty
  state.
- A state of 1 MiB or more (before: 16 MiB) is now kept as a journal. A script or test that reads the state file with
  `JSON.parse` fails; use [`readStateFile`](../mirage/docs/state-storage.md#read-and-change-state).
- A state file with a section of another shape (such as `tables` as text) is now refused with `StateFileInvalid` by
  `copyState`, `readStateFile` and a start alike. Correct or remove that section in a hand-written state file.

#### Commands and scripts

- On a project with one portal, `mirage serve --project` uses `--state DIR/FILE` as given. Move `DIR/<portal>/` to
  `DIR/` to keep the local data.
- Every command refuses an empty option value. In a script, leave the option out when its variable is unset.
- `mirage serve`, `mirage inspect` and `mirage data` refuse a `--site` or `PAQVILO_SITE` that the catalogue does not
  have. Name a listed site.
- A `dry-run` runtime reports `stateFile: null`. A script that passes it to `mirage stop --state` reads `stateKey`
  instead, or stops by `--project`, `--site` or `--port`.
- `mirage stop` ends a runtime only when its record confirms every option you give, also `--repo` or `PAQVILO_REPO`,
  `--env` and `--source-profile`. Correct a script that relied on an ignored option. Stop runtimes of the earlier version
  before you upgrade, or stop them without `--env`: their record does not name the environment.
- `mirage stop` for all portals of a catalogue or project exits with status 2 and `ok: false` when a runtime cannot be
  verified, as for one site. Handle that status.
- The stop command that `start` and `dev` print names only what is needed. A script that reads `--state`, `--runtime`,
  `--source` or `--repo` from it reads `stateFile`, `runtime` and `sourceDir` of `--json` instead.
- `render-sweep` on the state of a running Mirage ends with `StateFileInUse` when that state keeps changing for several
  seconds. Stop that Mirage then.
- With `mirage.profiles`, or for a project linked from a site that names a browser profile, run
  `paqvilo init --refresh-editor` and apply the proposed script updates.
- `mirage start`, `dev` and `serve` refuse a repeated single-value option. Remove the extra value. Existing npm scripts
  keep working: `npm run start -- --preset alt` still replaces the preset of the script. Replace
  `npm run mirage:dev:debug -- --debug-port <n>` by `npm run mirage:dev -- --debug-port <n>`. Another script runner may
  need the option removed from the script.
- `mirage inspect` and `mirage serve` refuse an unknown `--preset-mode`. With `--json`, the failures of `mirage inspect`
  have the codes `invalid_argument`, `configuration_error` or `command_failed` instead of `MIRAGE_FAILED`. A missing
  `--config` file is `CONFIG_NOT_FOUND` in every Mirage command that reads it, `mirage capture-shell` included; `status`
  and `stop` still find the runtimes of a removed catalogue.
- `paqvilo mirage inspect` is the same command as `lense mirage inspect`. For a site with `mirage.project` it reports that
  project: pass `--source` to inspect one export. Beside `--source` or `--project` it refuses an unknown `--env` or
  `--site`, and a `--source` folder that is no portal export fails with `source_not_portal_extract`. Both forms refuse
  `--portal` without `--project`, and `--source` or `--solution-root` beside `--project`.
- `mirage inspect --source` no longer reads the catalogue in the working directory (its Solutions, preset, personal file
  or `.env`) unless `--site`, `--config`, `--env`, `--source-profile`, `PAQVILO_SITE` or `PAQVILO_ENV` selects a site.
  Add `--site` to a script that relies on the catalogue's settings.
- `mirage inspect` now fails with `configuration_error` when a startup profile names a `defaultPersona` that no pack,
  saved state, preset or dataset declares: correct that key. It warns `STARTUP_PERSONA_UNCHECKED` when that cannot be
  told offline. In a project it fails only when no selected portal declares the persona, and warns
  `STARTUP_PERSONA_UNKNOWN_IN_PORTAL` for a portal that lacks it.
- `--json` without `--help` on `acceptance`, `parity-suite`, `baseline-suite`, `enrich-reference`, `reference-parity`,
  `verify`, `functions-host` and `demo` answers
  `--json applies only with --help, where mirage <name> prints its help as JSON.` on stderr. A script that parsed the
  JSON error of `functions-host --json` reads stderr.
- Update scripts that match old error texts. The refusal of an unknown key now ends with `; expected` and the accepted
  keys, in the catalogue, in project files and in the settings of packs and of the administration, also for the warning
  `PROJECT_CONFIG_KEY_UNKNOWN`. An unknown platform setting names the closest settings and where all are listed.
  Unknown-site errors of `analyze`, `mirage capture-shell` and project files
  now name the value and the configured sites; a broken personal project file is named once, not twice; errors about a
  `--session` discovery file of `lense agent` name the option, the path and `lense agent sessions`; and a missing or
  wrong `--project`, `--resource-map` or `--pack-module` file is reported with the option and path instead of a raw file
  system error.
- `mirage demo` refuses a repeated option, and the `mirage capture-*` commands refuse `--preset` also with `--help`. Give
  each option once and pass `--preset` to `mirage serve`.
- `analyze` has new Azure checks: `PP-AI-001` to `PP-AI-003`, `PP-SEC-005`, more headers in `FLOW-SEC-002` and Logic Apps
  in ARM templates. Finding counts can change, and a CI run with `--fail-on warning` can start to fail.
- `analyze` now reports `content.fetchxml-unbounded` for a portal query whose only bound is `top`, also in portal
  scripts, so a gate that runs `analyze --fail-on hint` can newly fail. Use `count` in such a query.
- `bootstrap-report` lists each finding once. Update a script that counts findings.
- `mirage bootstrap-report` does not report an unknown startup preset. Check it with `mirage inspect` or
  `mirage preflight`.
- When `mirage preflight` has to judge the plug-in steps, service endpoints and custom APIs of a preset, declare them in
  its `tables` instead of in `load`.
- `generatedAt` and `summary.timings` of `mirage bootstrap-report` and `elapsedMs` of `lense doctor` are printed only with
  `--timings`. Add it to a script that reads them.
- Reports list errors first, then warnings, then hints, in JSON and text. Select a finding by rule, code or file, not by
  its position. The finding lines of the `bootstrap-report` text start with the severity and the code.
- In JSON, `ok` is `true` exactly when the command exits with 0. A strict report with findings has `ok: false` and no
  `error`. Check `error` for a command that could not run.
- A file named `<name>.local.yml`, `.local.yaml` or `.local.json` beside a version 2 project file is read and checked as
  its personal settings. Rename a file that is not meant as an override.
- Add `*.local.yml`, `*.local.yaml` and `*.local.json` to the `.gitignore` of an existing project before you use a local
  project file. `paqvilo init --check` fails for a local project file, or a state folder chosen with `stateFile` or
  `stateDirectory`, that Git does not ignore.
- A standalone project that names a `catalogue` (or `extends`) and is started with `--project` takes the `mirage.port` of
  that site. Set `port` in the project file to keep another port. A site that links the project keeps its own port. From
  1.0.1 on, the key `catalogue` is refused: rename it to `extends`.
- `mirage render-sweep --strict` or with a baseline, and `portal-matrix --strict`, fail for a successful JSON response that
  does not parse (`invalid-json`). Correct the response or add it to the baseline.

#### Tests and administration clients

- In `paqvilo/mirage/testing`, a visitor's `json().traceId` is the trace ID. Read the audit ID from `auditId`.
- The same helpers report a lost or silent runtime as `RuntimeUnreachable`, `RuntimeTimeout` or `RuntimeConnectionLost`.
  Check `error.code`, not `TypeError` or `fetch failed`.
- Acceptance flows refuse a step or flow key that nothing reads, and a misspelt key in `expectedConsole` or
  `expectedPageErrors`. Move notes into the step's `description`.
- Errors and failed requests of a window that a local acceptance flow opens fail the flow. Fix them; `openedPages` lists
  the windows.
- `parity-suite` refuses plan, scenario, probe, discovery, default and rule keys that it does not read. It reports
  `blocked` when a scenario compared nothing or a page was cut at the snapshot limit, and counts differences beyond that
  limit. An invalid CSS selector is an error. Correct what it names.
- `portal-matrix --strict` exits 2 when a page sweep selects no page, and `--preset` or `--env` for an unknown portal or
  site is refused. Correct the selection.
- `PATCH /config`, `POST /reset`, `POST /reload` and `POST /presets/<id>/apply` answer a small receipt. Add `?full=1` to
  read the state from the answer, or `?summary=1` for its summary.
- `/_sim/api/diagnostics` lists a finding that every request to a page repeats once, with `count`, `time` (first) and
  `lastTime` (latest), and `status.diagnostics` counts these entries. In a test or a script that counts occurrences, add up
  `count`; one that looks for findings after a time compares `lastTime`, or reads `/_sim/api/logs?type=diagnostic`, which
  has a line for each. See [the findings that are listed once](../mirage/docs/sim-administration.md#activity-and-trace-routes).
  A finding about the query of a Web API read by ID has `<id>` for the key in `path`, so all rows share one entry. Match
  that text in a test that looked for the ID of a row.
  The lines of server logic and of the Liquid `log` tag, and the records of flow, connector and plug-in runs that went
  well, have a buffer of their own, as plug-in traces have: they no longer push findings out of the list.
  A finding cuts a text after 4,000 characters, and a sign-in finding quotes a long name or value of the request only in
  part. Both say so with `[cut, …]`.
- `GET /_sim/api/state?summary=1` no longer carries mappings, operations and content snippets. Read `/_sim/api/mappings`,
  `/_sim/api/operations` and `/_sim/api/portal-snippets`. `status.capabilityReport` is now `capabilityReport`.
- Through `/_sim/api/records`, declare a column in the table mapping before you write it, also for a table your Solutions
  export only in part. Owner columns need no declaration, unless the table is organization-owned. Keep `pageSize` at 100
  or less for records and audit.
- Every `/_sim/api` route refuses a query parameter it does not declare with 400 `InvalidQueryParameter`. Remove
  parameters that the route table does not list.
- An administration write that takes no body (such as `/reset`, `/shutdown` or a `DELETE`) now refuses a body that is
  not a JSON object with 400 `InvalidRequest`, or 413 over 8 MiB, before it acts. Send no body or a JSON object to these
  routes.
- `store.create`, `store.upsert` and `POST /_sim/api/records/<table>` refuse a value that is not a GUID for a
  `uniqueidentifier` primary key (400), and store a braced GUID without braces. Code that names its own ID for such a
  table must pass a GUID, or no ID.
- In a record list, use `$orderby`, `$top` and `$skip` with OData options or FetchXML; `sort`, `order`, `page`,
  `pageSize` and `search` are refused beside them, the last three also when empty. Send `order` only with `sort`, and
  `focus` and `partitionid` only with `search`.
- Every refusal of the administration API has the form `{ "error": { "code", "message", "parameter"? } }` with a PascalCase
  code, such as `NotFound`. Read `error.message` instead of `reason` from the 501 answer of
  `PUT /_sim/api/environment/profiles`. Send `content-type: application/json` with every body.
- The editors of `/_sim/` refuse a changed name or ID of an existing entry. The administration API refuses an unknown
  setting in `PATCH /_sim/api/dataverse/environment`, and paging values of outbox, message, trace, activity and audit
  requests that it cannot read (400). To delete a property through the API, list it in `$remove`.
- Public functions refuse an option they do not know, or one that would have no effect, with a `TypeError` that
  [names it](public-api.md). This covers an entry of `additionalPortals`, the functions of `paqvilo/dataverse`, and the
  methods of testing objects such as a runtime, a portal session and `session.request`. Correct or remove the option and
  check the test around it: for example `createPortalSession({ contact })` was an anonymous visitor.
  `runtime.createSession` no longer takes `origin` or `fetchImpl`.
- Do not pass the parsed options of your own command line to `loadCatalogue`, `loadConfig`, `loadDevTargets` or
  `resolveCatalogue`: pass only the selection options they accept, and `checkSource` and `resolveSources` in the third
  argument of `loadConfig` and `loadDevTargets`. `resolveMirageConfig` takes `{ configDir, sourceRoot, sourceDir }` and
  `analysis`, not a whole catalogue.
- A TypeScript project that declared `paqvilo/…` modules itself can remove those declarations. The real types can show
  errors that `any` hid.
- Code that reads `portal.webFiles` takes the bytes from `content` when `file` is `null`.
- On macOS and Linux, persisted trace files are readable only by the account that runs Mirage. Read them with that account
  or change their mode.
- The parameter of `prepareContext` is typed `any` or your own `BrowserContext`. Declare its type yourself, for example
  `(context: BrowserContext) => …`, where your code relied on inference.
- `observeContext` fails, instead of waiting for ever, when a page answers nothing for 15 seconds, and a page whose script
  never ends does not count as settled. The lifecycle observers reject in the same way. Correct such a page.
- A private site with `privateSiteContactIds` answers a visitor without admission as a hosted site does, no longer with
  401 for every request. Every method and every address of the site, also `/_services/` and `/resource/`, answers 302 to
  the sign-in, whatever `Accept` says. With the exact header `X-Requested-With: XMLHttpRequest`, a path that starts with
  `/_api/` answers 401 and any other path 200; both have no body, so `error.code` is gone. A test client must not follow
  the redirect (`redirect: 'manual'`), or it reads the sign-in page's 200. Expect 302, or send `X-Requested-With` and
  expect 401 on `/_api/`. Never take a 200 as admission without checking the content.
- **Three addresses of a private site answer without admission**, as on a hosted site, to a visitor without a cookie, with
  only the cookies of the site or with a cut admission cookie, and to a signed-in contact with the role Administrators:
  `/_services/about` (the platform's status page), `/_layout/tokenhtml` (an anti-forgery token) and a missing
  `/favicon.ico` (404). Do not use them to check that a visitor was admitted. See
  [Sign-in and administration](../mirage/docs/sim-administration.md).

#### Pages and Liquid

- **`compat.footerSpacing` is off by default.** Before, Mirage moved a footer that covered a button or link below the
  content, so a defect of the live page was hidden locally. The footer now stays where the sources put it, and the warning
  `PAGE_FOOTER_OVERLAP` names the page, the covered element, the amount and the window width. Remove
  `footerSpacing: false`; it still works and also turns the finding off. Correct the styles the finding points to, or set
  `true` to get the old behaviour. A layout test or screenshot that relied on the moved footer changes. See
  [when a project needs the setting](configuration.md#footer-over-the-page-content).
- **The sign-in address is written `/SignIn`** (before `/signin`), as every recorded site writes it: in redirects of a
  protected page, on the sign-in and account pages and in `status.bootstrap.signInPath`. Both spellings open the page.
  Correct tests that compare a `Location` header or a path with its letter case. Delete `observed.loginPath: /SignIn`. A site
  that exports `Authentication/ApplicationCookie/LoginPath` keeps that value.
- Mirage encodes text of `request`, `params` and `user` as a hosted site does. The site writes `| encode` into each line
  of a template before it runs it: into each output that starts with one of the three objects, and for the last `assign`
  of each object on the line. Remove `escape` where a page shows `&amp;lt;`. See
  [Text from the request and the user](../mirage/docs/liquid-parity.md#text-from-the-request-and-the-user).
- **An output `{{- params.q }}`, an `assign` written `{%- assign` and `{{ r['q'] }}` after `{% assign r = params %}` print a
  visitor's text without encoding**, as on the hosted site. Add `| escape` to such an output. A page copy, a content
  snippet and an included template each count their own `assign` tags.
- **`{% assign a = params['q'] %}{{ a }}`, `{{ request['params'].q }}` and `{{ user['fullname'] }}` print a visitor's text
  without encoding too**, as on the hosted site. Write a dot behind the object (`params.q`, `request.params['q']`), or add
  `| escape` to the output. `{{ params['q'] }}` is encoded.
- A hyphen after `{{` or `{%` also takes the white space before it inside a `raw` block, and the block prints the tag without
  its hyphens, as on a hosted site.
- Everything else takes this text as sent: conditions, filter arguments, `include` parameters, `cycle`, loops over a list
  of `user`, and an `assign` that another `assign` of the same object follows on the same line. Move that `assign` to a
  line of its own, or add `escape` where the page prints the value or puts it into `fetchxml`: there `a&b` or a quote
  breaks the query, and a visitor can change it.
- An assigned value of one of the three objects equals only its encoded text (`'a&amp;b'`), also when the `assign` has a
  filter such as `default`. Compare `request.params.x` directly, or compare the encoded text.
- When an `assign` with a filter follows a `|` in plain text or script on the same line, the page can show `| encode`,
  or a script with `||` breaks, as on the hosted site. Put a line break before the `assign`.
- A `raw` block is no exception: `{% raw %}{{ user.fullname }}{% endraw %}` prints `{{ user.fullname  | encode }}`. In a
  template that runs in the browser, use a variable with another name.
- A loop over `request.params` prints no names and no values, and `request.params | json` does not list cookies. Read
  each parameter or cookie by its name.
- The Liquid filter `json` does nothing, as on a hosted site: no quotation marks, no escapes, no commas in a list, and
  nothing for a missing value. In a template that builds JSON or JavaScript with it, write the marks and the escapes
  yourself. `paqvilo mirage liquid-inventory --portal <export>` lists the uses. See
  [The json filter](../mirage/docs/liquid-parity.md#the-json-filter).
- The Liquid filter `currency` with a culture alone answers a `Liquid syntax error`. Write `format: 'C', 'de-DE'` instead
  of `currency: 'de-DE'`. For the currency of a row, write `{{ row.x_money | currency: row, 'x_money' }}`: it prints the
  value with the symbol of the row's currency and the decimals of the named column, as on a hosted site. See
  [Filters and HTML](../mirage/docs/liquid-parity.md#filters-and-html).
- `page.breadcrumbs` ends below the nearest ancestor that the visitor may not read, as on a hosted site: the pages above
  it, Home included, are missing too. The `parent` and `breadcrumbs` of `sitemap.current` end there as well, and
  `is_sitemap_ancestor` is false for them.
- `sitemap['/path/']` answers with the site's Access Denied page for a page that the visitor may not read, and with its Page
  Not Found page for a path without a page, as on a hosted site. Before, it gave the title of the unreadable page, and
  nothing. Change `{% if sitemap[path] %}` to compare the `url` of the node. See
  [Pages and web links](../mirage/docs/liquid-parity.md#pages-and-web-links).
- `snippets.editable` is empty, as on a hosted site: neither `if snippets.editable` nor `== false` holds. Use
  `page.editable`, or the wrapper of `{% editable %}`. That wrapper writes `data-languageContext` with a
  capital C; change a test that compares the text of the page.
- `{% include p %}` with a variable of one letter prints `Liquid error: Length cannot be less than zero.`, as on a hosted
  site. Give the variable a longer name.
- On a hosted site, `{% include params.x %}` and `{{ 5 | format: 'N2', params.x }}` print the visitor's text in the
  error without encoding it. Mirage encodes it for `include`, and in the error of `format` it encodes only the `<` of a
  tag. Never pass a visitor's text to `include` or as the culture of `format`. See [Text from the request and the
  user](../mirage/docs/liquid-parity.md#text-from-the-request-and-the-user).
- `mirage inspect` warns `PORTAL_VISITOR_TEXT_UNENCODED`, with file and line, where a template prints a visitor's text that a
  hosted site does not encode. Add `| escape` there.
- `{{ Request.params.q }}`, `{{ User.fullname }}` and a tag with a quoted `'| escape'` print the visitor's text as it
  was sent, as on a hosted site. Mirage encoded it before. A hosted site also prints it as sent with `| escape_once`;
  Mirage does so only with `observed.liquidEscapeOnce: passthrough`. Write the name of the object in lower case and use
  `| escape`; `mirage inspect` names these places.
- A request value in a `{% substitution %}` block is encoded twice, as on a hosted site. Write `| escape` there: the value is
  then encoded once.
- Liquid in a page title now runs, for `<title>` only, as on a hosted site; `page.title` still prints the source. An empty
  title gives a blank `<title>`, no longer the name of the page. Fill in the title. See
  [the page title](../mirage/docs/liquid-parity.md#pages-and-web-links).
- Some wrong filter values now answer as on a hosted site: `{{ 5 | take: 'x' }}` and `skip` print
  `Input string was not in a correct format.`, `has_role` on anything but the user is an error, and `base64_decode`
  hands on a text that is no base64. By default, `minus`, `times` and `modulo` of an integer and a text print
  `Parameter count mismatch.`. Update tests that compare these.
- There is no `percent` filter; write `format: 'P0'`. `format: 'P'` prints `50.00%` without a space in English, and
  `base_currency` prints the symbol of the base currency instead of the dollar sign. Update tests that compare these.
- `format: 'D3'` on a number gives `Format specifier was invalid.`; write `format: '000'`. `#` writes nothing for 0,
  `#.##` writes `.5` for 0.5, and a comma at the end of a format divides by 1000.
- `{% serverlogic %}` without `operation` gives `status_code` 400, not 500, and an unknown or deactivated server logic 404,
  not 501. Name the function in `operation`, and correct templates that compare these codes. The guide lists
  [every code](../mirage/docs/operations.md#calls-that-a-hosted-site-refuses).
- A Liquid tag ends at its first `%}`, and an output at its first `}}` or `%}`, also inside quotes. A `%}` in an output
  stops the whole page. Assign a text with `}}` in a tag first, and move a `%}` out of a quoted text.
- A page request with markup in a query value (`<b`, `&#`) or with `<`, `>` or `&` in its path answers 500, as a hosted
  site does. A web file with `&` in its name is refused too. Correct tests that expect the page. Send a FetchXML paging
  cookie in a form post. `observed.requestValidation: diagnostic` turns this
  [rule](../mirage/docs/liquid-parity.md#refused-page-addresses) off.
- A portal Web API request with `<`, `>` or `&` in its path answers the same 500 page and changes nothing, for every
  method, for example a key such as `x_items(x_code='a%26b')` or an HTML entity such as `&lt;`. Read the row by its ID or
  with `$filter`. Correct tests that expect a JSON refusal or a 406 for such a path.
- A create or an update through the portal Web API with `?tag=x` answers 400 `9004010B` and writes nothing, as on a hosted
  site. A portal request cannot hand a `tag` to a plug-in. Send it straight to Dataverse.
- `HEAD` and `OPTIONS` to any table address of the portal Web API answer 406 with no body, as hosted sites do, also for a
  table that is not enabled or does not exist. Before, without `observed.webApiReadResponse: jsonnet-indented`, they
  answered 200, 400, 404 or 405. Change a health check or a test that sends `HEAD` to a row: send `GET` with `$select`, or to
  check that Mirage runs, `GET` or `HEAD` [`/_sim/api/dashboard`](../mirage/docs/sim-administration.md#health-feed).
- A URL-encoded POST to a page without a form target answers the page, not 400. Correct tests that expect the refusal.
- Ordinary portal pages use browser load timing. If a load handler depends on jQuery ready callbacks, enable
  [`mirage.compat.jqueryReadyBeforeLoad`](configuration.md#local-assets-and-compatibility).
- A code component's [table metadata request](../mirage/docs/code-components.md#table-metadata) (`getEntityMetadata`)
  answers 403 `9004010E` by default. Handle the rejection.
- An external sign-in provider whose name differs from another only in punctuation, non-Latin letters or after 48
  characters gets a new local address and default client ID. Update settings that name the old ones.
- A workaround that only silences the Application Insights loader can go: `standIn: telemetry` in `localResources`
  covers it.
- Classic and modern lists, subgrids and basic edit forms of a Bootstrap 5 site draw the link or button of a workflow
  action with `WorkflowId`, as on a live site, and with all rights in Global
  scope the `FilterCriteria` of a list action no longer refuses its request. **A signed-in contact with Read alone in
  Global scope can run the workflow of a list**: check which workflows your lists offer. The page sends the
  request without the signed configuration of the list
  ([workflow links](../mirage/docs/forms-lists-parity.md)).
- **Changed default:** with `confinePortalPages: true` and no `localResources`, Mirage answers the known telemetry scripts
  and Power BI report frames with a [local stand-in](../mirage/docs/platform-resources.md#replace-external-resources).
  Before, the policy blocked them. The finding `LOCAL_RESOURCE_STAND_IN` names the services. A test that expects a blocked
  request sets `localResources: []`.
- `GET /_services/portal/GetListViewConfiguration/<id>` answers as a live site: 500 with a message without read permission
  (it was 403), 404 with a message for an unknown id, and the configuration also for a list that no page includes as a
  modern list. Change a client or test that reads the old answers.
- Delete in a modern list deletes at once, as on a live site: the list no longer asks for a confirmation. A test that waits
  for the dialog must stop waiting. A refusal shows `Record deletion failed` in a message bar, not the error view of the
  list ([modern lists](../mirage/docs/forms-lists-parity.md#modern-lists-and-the-client-api)).
- A Bootstrap 5 site without an active web file `bootstrap.min.css` now links `/css/BootstrapV5/bootstrap.min.css`, as a
  hosted site does, and Mirage serves Bootstrap 5.2.2 there. Such pages had no Bootstrap styles before. Update tests that
  name `/css/bootstrap.min.css`.
- A Bootstrap 5 site whose active `bootstrap.min.css` has no content links that file, which answers 404, so the page has
  no Bootstrap, as on a hosted site. The finding `BOOTSTRAP_WEB_FILE_EMPTY` names it. Upload the content, or deactivate
  the web file to use [the platform's stylesheet](../mirage/docs/platform-resources.md).
- **The token of `POST /_services/auth/portalusertoken` has the recorded claims of the signed-in contact** (before only `sub`
  and the times), is valid for one hour and has an empty `nonce` in its header. `GET` answers 404 without a body. Some
  values, such as `aud` and `tid`, are invented by Mirage and stay the same for the website: do not compare them in a check.
  See [implicit grant tokens](../mirage/docs/sim-administration.md#implicit-grant-tokens).
- **Each site signs implicit grant tokens with its own key.** Before, the sites of a shared organization signed with one
  key. An API that accepts tokens of several sites must read `/_services/auth/publickey` of each. A generated key now
  stays the same over restarts, in `implicit-grant/` beside the state file: keep that folder out of Git, as the state.
  Configured keys sign as before.

#### Forms

- **The modal route without a form answers 200 with an empty document**, signed in, and signed out without a query, and it takes
  any text as its website segment (before 404 for both), as recorded. An unknown form, a missing segment and a refused page still answer 404
  or 403, and the form in the dialog still checks the table permissions. `observed.modalFormShell` and
  `observed.modalFormWebsite` are accepted and change nothing: delete them. From 1.0.1 on, both are
  removed, and a configuration that states one is refused.
- A form save does not check the view of a lookup, as on a live site, and the code `FormLookupOutsideView` is gone. Use
  table permissions or a plug-in to keep a visitor from choosing a row.
- A basic form with a secured column in a standard site asks the permission of the site's application user, as a live
  site does. Without it an edit form refuses a typed secured value together with all other changes, and an insert form
  cannot save at all. The finding `FORM_SECURED_COLUMN_REFUSED` names the form and the column: add the application user
  to a column security profile with that permission. A save refused by column security shows the Dataverse message.
- A basic form saves constant sum numbers that do not have the group's total, when the visitor is signed in, as a live
  site does: only the page's script checks it. `FORM_CONSTANT_SUM_NOT_CHECKED` reports it. Check the total in a plug-in
  or a flow if the data needs it.
- A rank order group without ties shows one message for each tied field. The default texts for a tie and for too few
  choices are the platform's. Update tests that compare them.
- A basic edit form stores an empty text from a code component as null, and saves an application-required column that
  a component posts empty. `FORM_COMPONENT_VALUE_MALFORMED` explains the 500 page for text that is no value of the
  column.
- A lookup row the visitor may not read brings the form back with a permission message. An ID without a row, or a
  drop-down value that was not offered, answers the 500 error page. Correct tests that expect another result.
- A form with an empty required file or image is saved, and so is one with an empty required lookup when page script
  removed the client check. Check them on the server, for example in a plug-in. A required text that holds only blanks is
  refused.
- Attach File refuses files as a hosted site does. A block that the server refuses leaves Submit disabled until the page
  is loaded again, and an empty note on the record; Mirage deleted the note and gave Submit back. Uploads of an empty file
  answer 400 `AU00010`, of a file over the form's size `AU00038` (before `FormAttachmentTooLarge`), and of an extension
  that the organization blocks `AU00029`. Another continuation token on an own upload answers 400 `AU00036`, before 404.
  The page sends each file name percent-encoded, and the server decodes `x-ms-file-name` without a marker header: encode
  the name in your own script, too. A note loses the colons of its file name, as in Dataverse.
  With `exe` blocked, `x.exe.` answers 500 `AU00016` and leaves an empty note on the record. Remove such notes yourself.
  When the server answers `AU00039`, the page opens the dialog "File upload limit reached" and the Upload button stays
  disabled. Correct tests that expect the old codes or texts. Without a configured `BlockedAttachments`, the default list
  of a Dataverse organization applies; set the list your organization has. See
  [Attachments](../mirage/docs/forms-lists-parity.md#submission).
- The page of a form with Attach File now refuses a type outside the form's also without "Restrict files to accept". Set
  that option when the type matters: only then does the server refuse such a file, now with `AU00029` and no text. The
  finding `FORM_ATTACHMENT_TYPE_REFUSED` names the accepted types. The type `*/*` now accepts every file also with the
  option on; Mirage refused them. The hint names no types for it. The type is checked before the size, and a blocked
  extension after it.
- Submit no longer waits for the upload of an Attach File control, as on a hosted site. Pressed before the server has
  opened a file, it saves the form without the file, with one empty note when only the answer was late. In a browser
  test, wait until `AttachFile_HiddenField_AnnotationIds` holds an ID for each chosen file before you submit. The browser
  console warns `FORM_ATTACHMENT_UPLOAD_PENDING` when a submit leaves a file out.
- A request of Attach File that fails without a JSON body (an empty 500 or a network error, for the request that opens a
  file also an HTML 403) shows no message. The file stays listed with a cancel icon, and after a failed block Submit stays
  disabled until you cancel it. Correct tests that expect the red line.
- The Attach File box of a form on an existing row needs Append To on that row, as on a hosted site. Add Append To to the
  table permission of the web roles that attach files.
- The download of a note (`/_entity/annotation/<id>`) writes a space of the file name as `%20`, no longer `+`, and adds
  `; charset=utf-8` to the content type. Correct tests that compare these headers.
- A plug-in step on the note of Attach File no longer sees `documentbody`. The `Create` has no file name either. The upload
  adds the name in an `Update` without `PreValidation`, and Submit sends an `Update` with the record alone. Check the file
  name at `PreOperation` of the `Update`.
- The rich text editor of a form column writes changed text as a hosted form does: in a
  `<div class="ck-content" data-wrapper="true" …>`, with a style on each paragraph and bold as `<strong>`. Text that
  nobody changed is posted as it is stored, and an emptied column stores null. Change tests that compare the whole
  value, and read text from the parsed HTML in scripts.
- Mirage's own rich text editor stands in the page, without a frame, as the hosted one does. Scripts, CSS and tests that
  reached its text through `iframe.fullPageContentEditorFrame` must select `.ck-editor__editable` instead. A test that
  calls `richTextBody` passes the `mode` that `resolveRichTextMode` returns, now `page`.
- The rich text editor no longer sends `rteEditorReady`, because the recorded hosted editor never did. A script that
  waited for it does not run: look for `.ck-editor__editable` instead. If your site sends the event, set
  `observed.richTextReadyEvent: sent`.
- The rich text editor has no Image button. Paste or drop an image, or use File Attachment > "Upload from this device",
  on a form that creates its row, too. The image is stored as a `<figure class="image">`. The command also shows when the
  site does not serve `msdyn_richtextfile` in the Web API; the upload then fails with a message. Change tests that click
  Image or compare the bare `<img>`.
- Basic and multistep forms accept a posted date only as a time with seven decimals, such as
  `2026-12-22T10:00:00.0000000`, alone or with `Z` or an offset, in every kind of date column, and save the date or time
  that a hosted form saves. Change tests that post another form, and update tests that compare the old date format
  message.
- A test that posts user-local times without `Z` for a visitor in another zone must send `timeZoneCode`:
  `settings.timeZoneOffsetMinutes` and `observed.portalQueryTimeZone` do not apply to posted dates.
- An insert form now reads the record that a lookup names with `RetrieveMultiple` before the `Create`, and the `Create` names an
  empty lookup with null, as on a hosted site. Check plug-in steps on `RetrieveMultiple` of the looked-up table, and steps that
  test whether the Target contains the lookup.
- A row action of a list or subgrid with a `FilterCriteria` that cannot be asked, a bare `<filter>`, invalid XML or a
  fetch on another table, no longer fails the whole grid: the grid answers, every row keeps Delete and Deactivate as on a
  hosted site, any other row action is on no row, and the finding `GRID_ACTION_FILTER_UNRESOLVED` names the reason. So does
  a query that fails. A criterion with `aggregate="true"` takes the action from every row. Write the criterion as a full
  fetch on the table of the grid.
- The criterion of a form, list or subgrid action is no longer limited by the visitor's table permissions, so one that
  joins a table without a permission can now offer the button. A grid answer also holds an entry with the id of the
  signed-in contact when the grid has a Deactivate action with a criterion: change a test that counts
  `DisabledItemActionLinks`.
- A basic form that is refused to a signed-in contact for a row out of the reach of a Contact permission now sends the
  query of its Delete and Deactivate criteria, as a live site does. The page does not change. A plug-in step on `RetrieveMultiple` of the table receives that query.
- A delete from a subgrid of a form no longer asks the `FilterCriteria` of its action: the Delete right of the table
  permission decides, and a refusal answers as that of a list. Protect the rows with table permissions. Delete on a
  subgrid without a relationship answered 501; it deletes now.
- The workflow button of a basic edit form under a `FilterCriteria` runs at once, without a dialog of Mirage. The criterion
  only decides whether the button shows: the service runs the workflow for every row that a contact with Read and Write in
  Global scope names. Check the condition again in the workflow.
- The `FilterCriteria` of a Delete, Deactivate or Activate action of a basic form only hides the button, as on a live
  site. Whoever holds the table right can send the request for any row in its reach, where Deactivate and the button of
  Activate answered 403 before. Protect the
  rows with table permissions. The start names such forms with the warning `FORM_ACTION_CRITERION_NOT_ENFORCED`. Both
  requests also work on tables that no form or list offers: check who holds Delete and Write, Anonymous Users included.
- Delete, Deactivate and Activate requests of `/_services/` answer as a live site. Without `X-Requested-With:
XMLHttpRequest` or without the anti-forgery token they get the 500 error page and do nothing: a script with `fetch` must
  send both headers. A signed-in contact whose token the site did not issue gets the same page, where the answer was 403. Without the right a signed-in contact gets 403 with the text of the portal in `Message` and without
  `InnerError`, and a visitor who is not signed in gets **200** with that text and the 403 in `X-Responded-JSON`. Correct
  clients and tests that take this 200 for a success; the trace still names the missing permission. The page shows a
  refusal to a contact and sends a visitor to the sign-in.
- The button of a Delete, Deactivate or Activate action of a basic form is hidden only by a full `<fetch>` on the form
  table that finds no row, also an aggregate one. Table-specific actions such as Close Case keep their button rule. A bare `<filter>`, invalid XML, another table and a failing query show it. Write the
  criterion as a full fetch if it must hide the button. A hidden button is in the page with the class `hidden`, which
  the page script adds to Delete, Deactivate and Activate: a test of the served HTML reads `Enabled` in `data-form-layout`.
  Deactivate and Activate post to their `/_services/` address also with a criterion: change tests that expect otherwise.
  [Actions, lookups and modals](../mirage/docs/forms-lists-parity.md#actions-lookups-and-modals) has the details.
- A create dialog now shows a missing right in the validation summary, without `#MessagePanel`. Check page scripts and
  tests that read `#MessagePanel` in the dialog. `observed.formSubmissionErrorMarkup` or
  `observed.formSubmissionErrorMessage` keeps the panel.
- A basic insert form with `refentity`, `refid` and `refrel` of a one-to-many relationship in its address, such as the
  create dialog of a subgrid, opens its lookup empty and always saves the record of the address as the parent. A record
  that the visitor chose instead is still checked, and one that they may not use refuses the save. After the Create the
  form sends an Associate, which runs an Update of the new row at depth 2. Check plug-in steps on Associate and on Update
  of the child table: they now also run for a row created here. Check page scripts that read the lookup of such a form.
- A plug-in step that refuses the Update inside that Associate no longer refuses the save: the row stays and the page shows
  the success, as on a live site. Mirage reports `FORM_ASSOCIATE_REFUSED` with the step and the relationship.
- The create dialog of a many-to-many subgrid sends an Associate for the new row, so plug-in steps on Associate run. It no
  longer refuses a row that only the Parent permission over that relationship allows, below a parent permission with
  Contact scope.
- A basic form now shows a signed-in contact the plug-in's own text when a plug-in refuses the save, as on a live site,
  also when `Site/EnableCustomPluginError` is absent or `false`. It showed "An unknown failure has occurred" before.
  Update tests that expect that text, and do not rely on `false` to hide a plug-in's text. A dialog and a visitor without
  a sign-in keep the generic text.
  [Plug-in refusals](../mirage/docs/forms-lists-parity.md) has the recordings.
- `#MessagePanel` of a refused save now has the same markup with Bootstrap 3 and 5, as on a live site: a close button,
  and the text in `<p class="text-danger">` inside `#MessageLabel`. Bootstrap 3 had neither, and the message about
  dangerous input had no paragraph. Only the button differs between the versions. Update tests that compare this markup.
  `observed.formSubmissionErrorMarkup` keeps its own.
- The validation summary in the answer to a refused post now has `role="alert"`, and no `tabindex` and no roles on its
  header and list, as on a live site. The page's script still sets them on load. Update tests that read the answer itself.
- A timeline now follows its form metadata of type Timeline and refuses files by type and size, as on a live site. Settings
  under other names than a live site reads refuse every file: correct the keys that the warning
  `FORM_TIMELINE_KEY_WITHOUT_EFFECT` names. It replaces `FORM_TIMELINE_METADATA_UNSUPPORTED`. The control has the class
  `entity-timeline` instead of `entity-notes` on Bootstrap 5, and a script that posts a file must send the
  `attachmentSettings` of a page. The rules of the form that wrote them count, also for another record or on another form of
  the table and after the metadata changed, so a visitor can choose the most generous ones: load an open page again after a
  change. Settings changed by hand answer 500, also without a file, and a
  visitor without Create on the comment gets 400. A live site checks no file when the settings are missing, so check files in
  a plug-in too. A timeline whose form has metadata of type Notes only has no Add button: add metadata of type Timeline.
  `PORTAL_TIMELINE_METADATA_MISSING` names such a form. The [timeline guide](../mirage/docs/forms-lists-parity.md#notes-and-the-activity-timeline) has the details.
- The frame of an open form dialog of a list or subgrid now has a `src` without the origin, as on a live site, such as
  `/_portal/modal-form-template-path/…`. Correct a script or test that compares the whole address. The details and edit
  frames also have a `title`, and a quick view that never showed a record has no `height: 0px`. After closing, the
  details and edit frames keep their `src` and `title`: a test that waits for an empty frame must wait for the hidden
  dialog instead.

#### Queries and Web API

Test portal and Dataverse clients separately. For a write, check the stored row as well as the response.

- **Some answers of the portal Web API that needed an `observed` setting are now the only ones**, because no recorded site
  answers otherwise. The settings are accepted and change nothing. `OBSERVED_VALUE_REDUNDANT` names each: delete the line.
  From 1.0.1 on, these settings are removed, and a configuration that states one is refused.

  | Setting                        | Before, without the setting                                                                                 | Now                                                                                                            | What to change                                             |
  | ------------------------------ | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
  | `webApiDateParsing`            | A date such as `7/8/2025` in a write answered 400.                                                          | It is read month first (July 8) and answers 204.                                                               | Send ISO dates if you mean another order.                  |
  | `webApiCountSegment`           | `/$count` answered the number of rows.                                                                      | 400 `9004010D`, `0x80060888`, on a table with a column list.                                                   | Use `$count=true` and read `@odata.count`.                 |
  | `webApiFetchAllAttributes`     | FetchXML `<all-attributes/>`, or a query without an attribute, answered the listed columns.                 | 403 `90040101` "Attribute All Columns in table … is not enabled for Web Api."                                  | Name each column.                                          |
  | `webApiFetchNameAttributes`    | A FetchXML attribute such as `x_parentidname` was checked as a column, and a listed one returned its value. | 200 without that property, listed or not. With an `alias`, or in a `link-entity`, a listed name still answers. | Read the formatted value of the lookup.                    |
  | `webApiMutationPermissionText` | "You don't have permission to update x_order entity."                                                       | "You don’t have permission to update x_order table.", and "… to create records for x_order table."             | Compare the code (`90040102` to `90040104`), not the text. |

- **With the site setting `Webapi/error/innererror` `true`, each refusal of the portal Web API has an `innererror`**, as
  recorded; before, only failures of Dataverse had one. A 500 `9004010A` and the 404 of a missing row have none. Delete
  `observed.webApiInnerError: all-errors`. The value `dataverse-errors` keeps the former answer. Correct tests that compare a
  whole error object.
- **On a site with enhanced authorization a link needs Append and Append To on both tables**, as recorded. This applies to a
  note, a lookup and a many-to-many link. Before, one right on each side was enough. Without the others the answer is 403
  `9004010D` "Common Data Service error occurred.", and the inner error names the privilege. Add the rights to the table
  permissions; the hosted site needs them too. See [the table](../mirage/docs/dataverse-parity.md#links-under-enhanced-authorization).
- **A parent table permission without Read opens more child rows**, as recorded, when it has every other right: in a chain of
  three from a Contact permission, and for writes of a child row or note below one. Before, Mirage refused them. Do not rely
  on a missing Read to protect child rows: change the child permission or the scope. See
  [parent permissions without Read](../mirage/docs/dataverse-parity.md#parent-permissions-without-read).
- **On a site with enhanced authorization a visitor, signed in or not, needs Read on a table to create or change its rows**, as
  recorded, in the portal Web API and in forms. Before, Create or Write was enough. Without Read the answer is 403
  `9004010D`, and an insert form shows the text of Dataverse. Add Read to the table permission; the hosted site needs it
  too. Standard authorization is not affected.
- **On such a site the rows below a parent table permission without Read are open too**, as recorded; before, Mirage hid
  them. A list of notes without Read on their parent table, and taking a row from its parent, now answer the recorded 403
  `9004010D`. See
  [the rules](../mirage/docs/dataverse-parity.md#rows-below-a-parent-permission-under-enhanced-authorization).
- **`total_record_count` of a Liquid `fetchxml` is `-1` unless the query has `returntotalrecordcount="true"`**, as
  recorded; before, Mirage always gave the number of rows. For a table that the visitor may not read it is 0. Add the
  attribute where a template shows or tests the count.
- On a site with enhanced authorization a create in the portal Web API on a table where no permission gives the visitor
  Create answers 403 `90040103`, as recorded; before, it was `9004010D`. Custom activity tables use the activity
  privileges there, as `prvReadActivity`, so their rows can be created and changed. The permissive mode refuses no write there.
- The SchemaName of a custom table is its name in the export also when that is in lower case, so a privilege is
  `prvReadx_order`, as in Dataverse; before, Mirage wrote `prvReadX_order`. Privileges are still found in either spelling.
- A `DELETE` of the `$ref` of a many-to-many link needs neither the navigation in `Webapi/<table>/fields` nor Write on the
  row, only the association rights, as recorded. To keep visitors from removing links, take away Append or Append To. The
  removal of a web role from a contact still needs both. A `POST` without Write on the row now answers 403 `90040103`, where
  it answered `90040102`.
- `observed.webApiTwoDigitYearMax` no longer needs `webApiDateParsing`.
- A page's `{% fetchxml %}` and the portal `/_api?fetchXml=` now ignore `top` and return every matching row, as a hosted
  site does. Replace `top` with `count` in portal FetchXML that must limit its rows, or use OData `$top` on `/_api`, and
  correct tests that expect fewer rows. `observed.liquidFetchTop` is still accepted and changes nothing, so it can be
  removed. From 1.0.1 on, the setting is removed, and a configuration that states it is refused.
- Literal FetchXML `ne` and `neq` match stored nulls in numeric, money, Boolean and choice columns. `not-like`,
  `not-begin-with`, `not-end-with` and `not-in` return rows with an empty column too. Add a `not-null` condition where a
  page or plug-in must not get them.
- A condition on a column that column security hides matches no row, also with `null` and `not-null`. This applies to
  `fetchXml` and `$filter` in the Dataverse Web API, plug-in queries and portal reads under enhanced authorization. One
  exception is a negative `$filter` condition through a lookup on such a column in the Dataverse Web API
  (`parent/column ne 'x'`, `not contains(...)`): it returns every row, as Dataverse does, instead of none.
- A top-level `$orderby` in the Dataverse Web API ignores a column that column security hides, and `DoesNotContain` in a
  `QueryExpression` answers `0x80041120`.
- In a Dataverse Web API collection read, `$expand=children($orderby=column)`, one-to-many or many-to-many, returns the
  related rows in the true order of a hidden column, as Dataverse does; the values stay null. Do not rely on column
  security to keep the order of values secret.
- The base amount (`<column>_base`) of a hidden money column is hidden with it, in every read that applies column
  security. Grant Read on the money column where a caller needs its base amount.
- A one-row Dataverse Web API read with a one-to-many `$expand` inside another one-to-many `$expand` returns the inner
  collections empty, as Dataverse does, and accepts `$orderby` there. Read the inner rows with a second request or a
  collection read.
- FetchXML that is not well-formed is refused, such as a `<` in an attribute value. Write `&lt;`.
- In portal Web API FetchXML, a signed-in contact with `Global` Read on every table of the query can join a table that is
  not enabled for the Web API on two text columns in [more ways](../mirage/docs/dataverse-parity.md#columns-and-joins-the-web-api-does-not-enable),
  as on a hosted site. Before, Mirage answered most of them with 403. The answer shows whether a value is stored in that
  table, so do not rely on the enabled setting to hide its values. A link in a filter with a link type other than `any`,
  `not any`, `all` or `not all` now answers 500 `9004010A` instead of 400.
- A scoped portal read returns each row once. Remove code that filters repeated rows and correct tests that count them.
  The finding `PERMISSION_QUERY_DISTINCT_FORCED` replaces `PERMISSION_QUERY_ROW_MULTIPLICATION`.
- A Liquid `fetchxml` query with a join under a Global permission can return a row once per joined row. Add
  `distinct="true"` where needed. In tests that compare `q.xml`, expect `count="5000"` and `page="1"` for a query that a
  permission grants without them, `neq` written as `ne`, and Contact permissions, also through a Parent permission, as a
  filter in their `link-entity`. Such a join returns only the visitor's rows of that table. The Account, Self, Custom
  Access and combined permissions of a joined table show as a filter in the join too, before nested joins.
- A Liquid `fetchxml` join to a table that no table permission lets a signed-in visitor read now returns all rows of that
  table, as a hosted site does. Mirage returned none and hid the leak. Look for the finding `PERMISSION_JOIN_WITHOUT_READ`: it
  names the table. Add a table permission for it, or remove the join. The portal Web API still refuses such a join. The
  intersect table of a many-to-many join needs no permission and is not named, unless the query returns its columns or
  does not go on to the other table.
- A portal query can test rows that a signed-in visitor may not read, as on a hosted site. A filter link with
  `link-type="any"` applies no table permission, and `any` and `all` in the `$filter` of a portal Web API list check the
  permission and the condition on separate rows, for a table with a Contact permission also inside `or` and `not`. In the
  `$filter` of an `$expand` they check no permission of such a table. The findings `PERMISSION_ANY_LINK_UNCHECKED` and
  `PERMISSION_LAMBDA_UNCHECKED` name the table. Do not rely on table permissions to keep such a condition secret.
- An `any` in a portal Web API `$filter` over the rows that point at a row of the same table can leave out rows of a table with a
  Contact permission, as on a hosted site. The finding `PERMISSION_LAMBDA_OWN_TABLE` names the table. Filter the rows that point,
  and read the lookup from the answer.
- An `any` or `all` directly around another one over a table with a Contact permission now answers 400 `9004010D`, as on a
  hosted site. Filter the middle table in a request of its own.
- A table permission of the Contact, Account or Parent scope that you switch off in `/_sim/` now stays off. Before, Mirage
  switched it on again while it saved the change. A permission that Mirage closed because its web roles were missing
  opens again when they are back, and gets all of them back. Check the permissions that you had switched off, and switch them off once more.
- `PATCH /_sim/api/permissions/<id>` with `roles` now changes the web roles of an exported permission's local copy. Before,
  it answered 200 and the earlier web roles kept their access. A name that no active web role has, and `roles` that
  contradict `roleIds`, are refused with 400. Check the copies whose web roles you changed by name.
- Several portals in one organization with the grant source `configured`: each portal now has the local copies of its
  own exported permissions. Before, only the first portal had copies, and starting another one first deleted them. A
  portal without copies in your state gets them at the next start, so its tables open as in its export: check the
  permissions that it should not grant. If you deleted every copy in the state of a single portal, and first open that
  state in a group where another portal starts first, the copies come back: delete them again. When you chose no grant
  source, an edit of an exported permission is now refused with 409, as with `combined`; before, it answered 200 and
  changed nothing in force.
- `roles` and `roleIds` of a local table permission now say the same. An edit of one list changes the other, and lists that
  name different web roles are refused with 400. Before, the IDs counted for a contact's web roles and the names for web
  roles chosen by name, and a permission with `roleIds` only was open to every visitor of the second kind. A state
  import, a preset and a dataset with lists that differ are refused too. A permission that your state already holds stays
  as it is written, and grants only the web roles that both lists name. The finding `PERMISSION_ROLES_CONTRADICT` names
  it: set its web roles in `/_sim/`. For the older state, 1.0.1 changes this, see above.
- A table permission with a field of another shape is refused with 400, also in a state import, a preset and a dataset.
  Before, `"operations": "read"` answered 500, and `"enabled": "false"` was stored and left the permission on. Correct the
  permissions in your saved presets and datasets that Mirage now names.
- A table permission that Mirage has closed stays off when you switch it off with a `disabledReason` of your own. Before,
  it opened again when the reason of Mirage was gone.
- Another grant source on the Access page (`permissionSource`) no longer discards your local table permissions. Copies that
  you switched off, edited or deleted, and your own rules, are back when you choose `configured` again. Changing the source
  therefore no longer copies the export anew: reset the state for that. A state that started with `exported` or `combined`
  has copies of the export for `configured` too. Decisions that an earlier release discarded are not in the state any more,
  so check the permissions if you changed the source before.
- With `settings.childPermissionRoles: intersect`, a child table permission whose web roles are all inactive or missing is
  now closed. Before, it opened for every web role of its parent permission.
- Switching a parent permission off does not close its child permissions, it can open them: delete the child permission or
  remove its web role. An active child permission whose parent permission is switched off now shows all rows of its table to
  every signed-in visitor who holds it, as a hosted site does. Beside another permission with Read on the table it shows no
  additional rows. With the
  Write or Delete right they can also change or delete these rows, also rows that another permission with only Read hides
  from them. A permission further below does so for all rows with a filled parent lookup. Mirage kept these tables closed
  and said that the child had no effect. Run
  `mirage inspect` and look for the finding `PERMISSION_OBSERVED_ORPHAN_UNRESTRICTED`: it names both permissions and the
  file. Switch the child permission off too, or switch the parent permission on. To keep the tables closed in Mirage only,
  set `observed.tablePermissionOrphans: closed`. With `unrestricted`, rows with an empty parent lookup are now returned too.
  A child permission without its own web role stays closed, as on a hosted site.
  This is recorded for an inactive permission with the Account scope, and for one with the Parent scope below an active Account
  permission, in a chain of at most three permissions. Below an inactive permission with the Global scope it is recorded for
  its direct child, through `/_api` and Liquid.
  [Every other case](../mirage/docs/dataverse-parity.md#not-recorded-below-an-inactive-permission) stays closed, among them an
  inactive Contact or Self permission; below an inactive Contact permission only an insert form creates a row. If
  your site opens such a case, set `observed.tablePermissionOrphans: unrestricted`.
  A child permission over a many-to-many relationship opens directly below an inactive Account permission when it gives only
  Read, for signed-in visitors, through `/_api` and Liquid.
- A visitor who is not signed in now gets an empty list instead of 403 `90040120` when the only permissions for them have the
  Contact, Account or Self scope, or the Parent scope below one of these, as on a hosted site. Beside such a permission, one
  directly below an inactive permission no longer shows its rows to them. Nor can they change or delete rows with a right that
  the other permission gives too.
- A permission directly below an inactive one gives its rights on every row to visitors who are not signed in too, when
  it has the web role for anonymous users, as on a hosted site. They can then change and delete every row and create new
  ones through `/_api`, also when another permission hides the rows from them; another permission closes only the rights
  that it gives itself. This is recorded for an inactive permission with the Parent scope below an active Account
  permission, and for an inactive one with the Global scope. Below the inactive Parent permission, a list, a subgrid,
  basic forms and the Delete and Deactivate of the two grids open the rows too, when the visitor has no other permission
  on the table; a list or a form of another table opens nothing of this one. In every other case Mirage gives these
  visitors nothing. The finding `PERMISSION_OBSERVED_ORPHAN_UNRESTRICTED` names these rights. Delete the permission or
  remove that web role from it, if they should not have them.
- A Create permission of the Parent scope now admits a new row without a parent for a signed-in visitor, as a hosted site
  does: one level below a permission with the Global, Account, Contact or Self scope, and two levels below one with the
  Account or Self scope. Mirage refused it, and still does in a longer chain. A visitor who is not signed in can
  do the same through `/_api` one and two levels below an Account permission and one level below a Self one, when the web
  role for anonymous users has all rights on every permission of the chain. Remove Create from that role if such visitors
  should not add rows. Require the parent lookup in the table or the form if every row needs one. To keep the refusal in Mirage, set
  `observed.parentScopeUnboundCreate: parent-required`. A create or update that names a parent row out of reach now answers
  403 `90040106`.
- A portal Web API `PATCH` with `"<navigation>@odata.bind": null` now answers 500 `9004010A` and keeps the lookup, as on a
  hosted site. Mirage emptied the lookup. Send `DELETE` to `<navigation>/$ref` to empty it. In a
  copy of the demo project, take over the change in `demo-workspace.js`.
- A list, a subgrid, an `entityview` and the lookup dialog of a form now show the joined columns of their view also for
  rows that a signed-in visitor may not read, as on a hosted site; Mirage left them empty. A view that only filters on a
  joined table lists rows by such values too. A table permission on the joined table does not hide them. Look for the
  finding `PERMISSION_VIEW_JOIN_UNCHECKED`, which names the view and the table, and remove the join and its column where
  the values must stay hidden. The dialogs that associate rows of a subgrid, the Excel downloads, the CSV download and the
  dataset code component of a list and the calendar of a list, its iCalendar address included, do the same. A sort by a
  column of a join inside a join now orders the listed table by its column of the same name.
- Only the [joins that were recorded](../mirage/docs/dataverse-parity.md#joined-tables-of-lists-subgrids-and-entityview)
  are open. Every other join keeps the permission of its table, so show a value by an outer join to a table under a
  `Contact` permission, or give the visitor the permission to read it. This covers a list, a subgrid and an `entityview`
  too: an inner join to a table that is not under `Contact` scope, a table under `Self`, `Parent` or Custom Access, and
  a join inside a join unless it and every join around it are outer joins, apart from the cases below. 1.0.1 changes
  this, see above. The CSV download of a subgrid does not open an outer join of the listed table. Of the downloads,
  those of a list and of a subgrid open an inner join to a `Contact` table (of a subgrid, only without a join below it
  or a filter in it); the CSV download of a list and both downloads of a subgrid also open a chain with an inner join
  behind a table that a `Global` permission reads. The lookup dialog of a basic form in insert mode opens a join of the
  listed table, outer or inner, to a `Contact` table or to a table without any permission, and an outer join also to an
  `Account` table. That of a basic form in edit mode and of an advanced form step that inserts opens an outer join to a
  `Contact` table and an inner join to a table without any permission. A create dialog and a step that edits keep every
  permission. The save of the form does not check the joins of the view again.
- A classic list and subgrid are also open for a signed-in visitor on a join of the listed table to itself under a
  `Contact` permission, on a many-to-many join and on a link with `link-type="any"` in a filter, as on a hosted site.
  Look for the finding `PERMISSION_VIEW_JOIN_UNCHECKED` where such a view must not show or test other rows.
- A list, a subgrid, an `entityview` and the dataset code component of a list are also open on a join inside a join with
  an inner join, both to `Contact` tables, and the code component on a single inner join, as on a hosted site. A subgrid
  is also open on such a chain whose first joined table a `Global` permission reads.
- A view with a link with `link-type="not any"` in a filter now makes the data request of a classic list or subgrid answer
  502, as on a hosted site. Mirage listed rows. The finding `PORTAL_VIEW_LINK_REFUSED` names the view. Use another
  condition in that view.
- A visitor who is not signed in reads some joined tables of a view too, as on a hosted site: the lookup dialog of a basic
  form that inserts over an outer join to a table without a permission of theirs, and a list, a subgrid, an `entityview`
  and the code component of a list over a plain join of the listed table to a table without a permission of any web role.
  The CSV and Excel downloads of a list show such a value too, over an outer join only.
- A Liquid `fetchxml` join shows no row of a table on which the visitor has only a permission that gives nothing, for example
  one whose parent is missing. Mirage showed every row. What a hosted site shows is not recorded, so do not rely on this. The
  new finding `PERMISSION_JOIN_NOT_RECORDED` names the table: add a working permission, or remove the join. A join by a
  lookup stays open beside an ignored Custom Access permission, as on a hosted site: such a permission does not protect a
  joined table.
- A visitor who is not signed in sees a table without any permission in a Liquid join of a table with a Global
  permission, as on a hosted site: by a lookup of that table with an outer or an inner join, by other columns with an
  outer join, and through a `link-type="any"` link in its filter. Every outer or inner join inside such a join, by a
  lookup or to child rows, is open too, and a switched-off permission that names no web role of the visitor does not
  close a join, nor does a permission of another web role directly below a switched-off Global one of that role. Other
  joins stay closed for this visitor, with the finding `PERMISSION_JOIN_NOT_RECORDED`. 1.0.1 changes this, see above. A
  permission of another web role, or one without a web role, does not close the join by a lookup, for a signed-in
  visitor either. Where visitors should not see its values, give their own web role a limited permission on the joined
  table, or remove the join.
- For a visitor who is not signed in, `q.xml` now has the whole filter of a `Contact` or `Account` permission on a joined
  table, with the empty id, as on a hosted site. The default profile left this filter out. Update a test that reads this
  text.
- For a visitor who is not signed in, Mirage otherwise asks the permission wherever an open read was recorded for a signed-in
  contact only: other joined tables of the grids and of the lookup dialog, a Liquid join to a table without a permission, a
  `link-type="any"` link and the name that a lookup control of a form shows. Give the anonymous web role the permission
  where a page needs these values. 1.0.1 changes this, see above.
- An inner link directly inside a `link-type="any"` link gets no permission filter for a signed-in contact who reads its
  table by `Contact` permissions only or holds no permission for it, in Liquid and in the portal Web API, as on a hosted
  site. Look for the finding `PERMISSION_ANY_LINK_UNCHECKED`, which names that table too.
- The search of a list, a subgrid or a lookup dialog now stands in the query as an `or` filter inside an `and` filter, as
  on a hosted site. Update a plug-in step or a test that reads the filter of this query.
- The dataset code component of a list now shows the joined values of its view also for rows that the visitor may not
  read, as on a hosted site, and can filter by them with the alias of the join. A filter attribute written as
  `alias.column` answers 500, and a sort by a joined column sends no order. Correct tests that expect empty values or that
  order.
- A drop-down lookup on an insert form whose view has an inner join to a table that the visitor reads in a scope only, for
  a visitor without Append and Append To, now holds only `Select`, as on a hosted site, and saves no other value. The
  finding `LOOKUP_CHOICES_DENIED` names the joined table. Give the rights, use the lookup dialog or remove the join.
- With `tablePermissionQueryPipeline: native-classic`, Mirage checks no joined table of a view, also in nested joins, links
  in a filter, downloads, feeds and the portal search. `PERMISSION_VIEW_JOIN_UNCHECKED` now names each of
  these tables. The rows did not change. Check the views it names, and remove a join that shows values that must stay
  hidden.
- The search of a list, a subgrid, an `entityview`, a lookup dialog or the dialog that associates rows looks only at columns of the
  listed table, and a sort by a joined column is accepted but does not order the rows. Correct tests that search or sort
  by a joined column.
- A calendar list with a field that names a column of a joined table now shows no events, as on a hosted site: its feed
  answers an error and its iCalendar address the error page with status 500. Mirage left the field empty. Look for the finding `CALENDAR_JOINED_COLUMN` and
  choose a column of the listed table. The iCalendar address without a range now has the events from ten years before to
  ten years after now, not all of them.
- The iCalendar file of a calendar list now has a `LOCATION` line, as on a hosted site. Correct a test that compares the whole
  file.
- A CSV download now has the form of a hosted site: every line ends with CR/LF, the last one too, every field is quoted
  and followed by a comma, and an empty value is left out with its place, so later values of the row move to an earlier column. The finding `CSV_DOWNLOAD_COLUMNS_MOVED` names
  the view. The file is served as `text/csv` with a plain file name, and its address without a key answers the error page
  with status 500. Correct tests that read the file by column, or use the Excel download.
- A list or a subgrid that is asked for the page after its last one answers the rows of the last page under the requested
  page number, as on a hosted site; Mirage answered no rows. Any later page has no rows. In a grid record, the columns of joined tables follow all columns of the
  listed table. Read the columns by name, not by position.
- A list with a dynamic filter on a choices (multi-select) column shows no filter panel at all, as on a hosted site, and
  its grid request finds only rows that hold exactly the chosen option. A fixed filter option with `contain-values` or
  `not-contain-values` on such a column answers 500, and the grid then hides its pager. Use a fixed filter set with
  `eq`, or [filter another column](../mirage/docs/forms-lists-parity.md#form-selection-and-metadata).
- `webApiFetchXmlLinkTypes` and `liquidFetchXmlLinkTypes` default to `portal-classic`. In portal FetchXML, `exists`, `in`
  and `matchfirstrowusingcrossapply` then work as inner joins that repeat rows, and `not any`, `all` and `not all` fail.
  The finding `WEBAPI_LINK_TYPE_IGNORED` names the table of a `matchfirstrowusingcrossapply` link in the Web API.
  Add `distinct="true"` or rewrite the query. For a site that shows the documented link types, set both to `dataverse`.
- A joined column without an alias is numbered with the joins that table permissions add, for example `x_part3.x_name`
  instead of `x_part2.x_name`, in Liquid and in the portal Web API. Give each join an `alias`.
- A `$filter` or `$orderby` through a lookup, or a `$filter` with `any` or `all`, in a portal Web API list needs a table
  permission with Read on the table it reaches, else 403 `90040120`. `any()` without a condition also needs `*` as that
  table's `Webapi/<table>/fields`.
- `$orderby=<lookup>/<column>` in a portal Web API list sorts by the listed table's own column when
  `Webapi/<table>/fields` lists one of that name. Rename or avoid such an order.
- With `tablePermissionQueryPipeline: native-classic`, a Liquid `fetchxml` join now returns only the joined rows that
  Account, Self, Parent or several combined permissions allow; before, a join could return rows of other accounts. Check
  pages that relied on the extra rows, and add the table permission they need.
- An aggregate Liquid `fetchxml` query that orders by `attribute` now fails, as on a hosted site. Order aggregate
  queries by `alias`.
- A Liquid `fetchxml` query now runs when the page first reads `q.results`. Before, it ran at the tag. A query that is never
  read does not run. If Dataverse refuses the query, the tag prints nothing, `q.xml` stays readable, and each use of
  `q.results` prints "Liquid error: Exception has been thrown by the target of an invocation.", as on every recorded site. The
  reason is in the new finding `liquid-fetchxml-error`, with the table, the template and the line
  ([when a query runs](../mirage/docs/dataverse-parity.md#when-a-liquid-query-runs)). Correct a test that expects the reason on
  the page, or that counts a query whose results the page does not read. A sweep baseline that names the reason still works.
- Delete `liquidFetchExecution` and `liquidFetchErrorMessage` from `observed`. They change nothing any more, and their former
  defaults `eager` and `diagnostic` cannot be selected. A configuration that has them still starts, and
  `OBSERVED_VALUE_REDUNDANT` names them. From 1.0.1 on, both are removed, and a configuration that states one is refused.
- The `right` of a Liquid `fetchxml` tag now has an effect without a setting, as on two recorded sites
  ([Liquid rights](../mirage/docs/dataverse-parity.md#liquid-rights)). `right:'write'` returns only the rows that the visitor may
  write. `right:'create'` returns no row to a visitor without a permission for Create, and **every row of the table** to a
  visitor with one. The warning `LIQUID_FETCH_CREATE_OPENS_TABLE` names such a page: remove the right there. Before, Mirage
  ignored the right. `liquidFetchRights: read-only`, the former default, still does so; set it only for a site that ignores the
  right.
- When the table permissions of the visitor need more than 15 joins, the reads below now fail as on the hosted site. A
  portal Web API read by ID answers 500 `9004010A` for every row of the table, where Mirage returned the row. A Liquid
  `fetchxml` query keeps its `q.xml`, each use of `q.results` prints "Liquid error: Exception has been thrown by the
  target of an invocation.", and `entities['<table>'][id]` gives nothing. The data request of an entity list answers 500
  with Dataverse's text. If a read now fails, the finding `PERMISSION_LINK_BUDGET_EXCEEDED` names the permissions:
  replace Parent permissions through the same lookup by one permission, or read the row with an OData list and
  `$filter`.
- Over the same limit, a page with a basic form in Edit mode is now the portal's error page with status 500, for every row
  of the table, and a subgrid already fails with 15 permissions, because its join to the parent row counts too. Mirage
  printed an error text in place of the form, and "You don't have the appropriate permissions." for a row without a path. A relation of a Liquid
  record, an `entityview`, a subgrid and a lookup dialog show the texts of the hosted site
  ([what the visitor sees](../mirage/docs/dataverse-parity.md#joins-that-permissions-add)). Multistep forms, Read-only
  forms and downloads follow, although they were not recorded. Correct a test that expects the earlier texts.
- A portal Web API list answers 400 `9004010D` with `cdscode` `0x8004430d` when table permissions add more than 27 filter
  links, for example 28 Parent permissions of one step. A lookup in `$expand` counts as one more, and so do the permissions
  of its table. Mirage returned the rows. `PERMISSION_LINK_BUDGET_EXCEEDED` names the permissions; replace several of them
  by one, or read the expanded table on its own. A many-to-many `$expand` of a list fails when the permissions of the
  expanded table add more than 25 filter links, and a many-to-many or a lookup `$expand` of one row when they add more
  than 27. Parent permissions on the same table, or whose parent table points at its children, count too.
- A read of one row by ID answers a one-to-many `$expand` inside another `$expand` with an empty array, as the hosted site
  does, although rows exist. Read them with a list, or with a request of their own. The new finding
  `WEBAPI_NESTED_EXPAND_EMPTY` names the `$expand`. In a list, the rows of an `$expand` that has another one inside, or is
  inside another one, have no `@odata.etag` and no `@odata.nextLink`.
- A list with an `$expand` inside another one is one query, so all its joins and the permissions of all its tables count
  against the limit of 27, those of a table that `$expand` names twice four times
  ([the numbers](../mirage/docs/dataverse-parity.md#joins-that-permissions-add)). Split such a request in two.
- A read of one row by ID with three levels of `$expand` that begin with a one-to-many one now answers 400 `9004010D`
  (`0x80060888`), as the hosted site does. Read the rows with a list.
- A plug-in step on a portal list with `$expand` receives a `FetchExpression` with the joins of the `$expand`, and a step on
  a read by ID has its queries in `RelatedEntitiesQuery`. A step may not change these joins.
- A plug-in step on an OData list also receives the query of the hosted site for a Parent permission of one step on the
  same table, or whose parent table points at its children. The query names `returntotalrecordcount` only with `$count=true`.
- A list with permissions that Mirage cannot count is now checked with the others alone, so it can fail where it answered.
  Look for the new info finding `PERMISSION_LIST_LIMIT_UNCHECKED`: it names a table whose list can fail on the hosted site although it
  works in Mirage, because it has many permission paths or would pass the limit by an estimate. The guide lists
  [the paths that are counted](../mirage/docs/dataverse-parity.md#joins-that-permissions-add).
- A Parent permission directly below a Contact permission shows a signed-in visitor its child rows although the Contact
  permission grants no Read. The same holds below a Global or Account permission that has every right except Read. Check
  each such permission: to hide the rows, turn off Read on the child permission. Below a Self permission, in a longer chain
  and for a visitor who is not signed in, Mirage still needs Read on each parent permission.
- When a query has its own join to the parent table, the join that a permission adds is named
  `generated_alias_<table>_1`. Update tests that compare `q.xml`.
- A plug-in step on a portal `/_api` read receives a `FetchExpression`.
- A plug-in step on the read of a one-to-many subgrid receives the parent row as a `link-entity`, not as a condition on
  the lookup. The link counts as one join. If the view and permissions already use all 15, raise the join limit: an
  organization with a raised join limit sets both `QueryLinkEntityLimit` and `FetchLinkAndFilterLimit` under `platform`.
- A portal FetchXML query that uses a column of a table without the Web API enabled answers 403 `90040101`, not 404.
- A portal FetchXML answer also contains a column that the query uses only for ordering, now in Liquid `fetchxml` as in
  the portal Web API; a `distinct` query and an order inside a `link-entity` add none. Correct tests that compare whole
  rows.
- `startswith`, `endswith` and `contains` in a portal Web API `$filter` ignore `eq false` and `ne true`. Write
  `not startswith(...)`, and add `<column> ne null` where empty rows must stay out. Check `$filter` in cloud flows and
  server logic too.
- The filter rows of a Dataverse flow trigger compare text with letter case, and a row without a value meets neither
  `startswith(...)` nor `not startswith(...)`. Correct the case of the texts, and add `or <column> eq null` where empty
  rows must start the flow.
- A lookup, customer or owner column among the select columns of a row trigger now counts: an update that writes it starts the flow.
  Name it `x_parent`. With `_x_parent_value` the flow never runs, as in Power Automate, and `FLOW_TRIGGER_SUBSCRIPTION_FAILED`
  names the right name.
- Row triggers that start each other now stop after 32 runs in a row, not after 8. A flow that loops without an end does more work
  before `FLOW_TRIGGER_LIMIT` stops it. End the loop with a trigger condition or filter rows.
- The trigger body of a deleted row holds only its id, `SdkMessage` and `RunAsSystemUserId`, and empty columns are missing from that
  of an added or modified row. Read them with `?`, as in `triggerOutputs()?['body/x_name']`, and keep what you need of a row
  elsewhere before it is deleted.
- A flow for deleted rows that has filter rows now runs, for every deleted row: Power Automate ignores the filter there. Until now
  the trigger failed. The finding `FLOW_TRIGGER_FILTER_IGNORED` names the flow.
- A flow that starts for added rows only and has select columns no longer runs: Power Automate refuses its subscription. The
  finding `FLOW_TRIGGER_SUBSCRIPTION_FAILED` names it. Remove the select columns, or include modified rows.
- A lookup or owner given as a bare ID is refused and nothing is written. Write `<navigation>@odata.bind` and list that
  name in `Webapi/<table>/fields`, exactly as the page sends it, for example `x_Region`. The portal compares these names
  case-sensitively. A listed lookup name answers 400 `9004010D`, an unlisted one 403 `90040101`, and `ownerid` 400
  `90040100`. The Dataverse Web API answers 400 `0x80048d19`, or `0x80060888` for `_<lookup>_value`; update tests that
  expect other codes.
- A `*` beside a column in `Webapi/<table>/fields` is ignored: `x_name,*` works as `x_name`. Correct tests that expect
  403 `90040122`. A list that is only `*` still refuses reads so, but only after an unknown column, a missing row and a
  missing table permission. Such a table can be read through `$expand`.
- A portal read answers 404 for a missing row, and then 403 `90040120` without a table permission, also when it names a
  column that the list does not enable. Correct tests that expect `90040101`.
- A read without `$select` answers 403 `90040101` when `Webapi/<table>/fields` names no column of the table. Correct
  misspelled names in the list.
- A lookup has two names in `Webapi/<table>/fields`. FetchXML needs the lookup's own name (`x_board`), and `$select`,
  `$filter` and `$orderby` need `_x_board_value`: list both when FetchXML and OData requests both read it. The portal
  Web API now answers 403 `90040101` to a FetchXML condition, order, aggregate or `valueof` on a lookup when only the
  `_x_board_value` name is listed; before, only a returned attribute was checked this way.
- A portal Web API request that names the primary key now answers 403 `90040101` when `Webapi/<table>/fields` does not
  list it. Add the key to the list for pages that name it in `$select`, `$filter`, `$orderby`, a lambda, a lookup path,
  an `$expand` option, FetchXML, `/$value` or the body of a POST. `from` and `to` of a `link-entity` need no listing,
  and rows still carry the key when the request does not name it.
- Replace reads of `/_api/<set>(<id>)/<column>` and `/_api/<set>(<id>)/<children>` with `$select` or `$expand`. They
  answer 403 `90040101` "All Columns", also when the column is listed.
- The portal Web API no longer returns a lookup that an OData request names only in `$orderby`. Add `_x_parent_value` to
  `$select` where a page reads it.
- To set `ownerid@odata.bind` on the portal, give the web role a table permission with Append on the user or team table,
  and Append To on the written table.
- The portal Web API accepts a lookup bind or a lookup's `$ref` that names another existing entity set. Correct tests
  that expect 400, or 404 for an unknown entity set. A `$ref` to a missing row answers 404.
- Follow the returned `@odata.nextLink` and repeat `Prefer: odata.maxpagesize=N` on each
  [Dataverse request](../mirage/docs/dataverse-api.md#queries-and-metadata).
  [Portal paging](../mirage/docs/dataverse-parity.md#portal-web-api-paging) depends on permissions and site behaviour.
  Recheck tests that assume a filter or page boundary.
- Read `seriesid` and `stageid` instead of `_seriesid_value` and `_stageid_value`, also in `$select` and
  `Webapi/<table>/fields`.
- Code that reads the formatted value of a date grouped by fiscal year as a number reads the value itself.
- A test that expects 400 for an order, a group, an aggregate or `distinct` over a masked column, or for a condition on it
  through a lookup or `any(...)`, gets 200 with masked values, in the order of the stored values.
- Set `canread` to 4 in the update that sets `canreadunmasked` on a field permission, after the column has its masking
  rule. Otherwise the update answers 400, or 404 `0x80040217` without a rule.
- Remove masking links to money, decimal and float columns from your data. Dataverse refuses them.
- A money column that takes the precision of its currency is stored with the decimals of the row's currency, and its base
  amount (`<column>_base`) has those of the base currency, as in a hosted organization. Update expected amounts of rows in
  another currency. An `exchangerate` of null for a currency is refused with 400. See
  [Currency](../mirage/docs/dataverse-contract-modules.md#currency).
- A list writes a negative amount in parentheses, `(£1,234.56)` instead of `-£1,234.56`. A list and `/_api` write a `_base`
  column with the symbol of the base currency instead of that of the row, as on a hosted site. Update tests that compare
  these texts.
- A calculated money column is no longer rounded to the precision of the column: 0.25 times 0.5 reads 0.125, as in a hosted
  organization. Read the formatted value where a page shows the amount.
- Creating a calculated column with `Now` in a time-zone-independent or date-only column, or with the minutes from `Now` to
  a time-zone-independent column, is refused as in a hosted organization. Use columns with the behavior User Local.
- A write that includes a formula column is no longer refused with 400: it succeeds and the value is ignored, as in a hosted
  organization. The warning `FORMULA_WRITE_IGNORED` names the column. Remove the column from the write, and update a test
  that expects the error.
- `ExecuteFxExpression` answers as a hosted organization does: a scalar in `Value` instead of `Result`, a record as its own
  properties, an error as 400 `0x80040265` with every message, and a formula that does not check as 400 `0x80040224`. Read
  `Value` in a script that read `Result`.
- Power Fx `Sort` and `SortByColumns` put blanks last in both directions and order text by culture (`a`, `A`, `ä`, `b`), as
  recorded for a hosted organization. Update expected orders. An order that Dataverse itself applies to a table does not change.
- Power Fx `Table()` with an error in one row keeps the other rows: `IsError` of the table is false, and `ExecuteFxExpression`
  answers 400 `0x80040224` for it. A function that reads the rows still answers the error.
- Expect masked values in the columns that a masking rule of your Solution covers. Rows you added as data for the same
  rules can go. Move a link that `SOLUTION_MASKING_RULE_FOLDER` names to the folder of its rule: until then its column
  reads null.
- FetchXML, dataset and column checks on a Power Pages runtime find unknown columns of Solution tables whose portal Web
  API is off. Correct the names they report.
- The [Azure file Web API](../mirage/docs/storage-providers.md#azure-file-web-api) answers as recorded on a site with its
  storage configured:
  - Send `chunkSize` with every `UploadBlock`. Without it the answer is the platform's 500 page.
  - An upload token is the ID of its note. For a signed-in visitor with the
    [recorded permissions](../mirage/docs/storage-providers.md#azure-file-web-api) it takes a new file after the upload
    has finished, and the ID of a plain note works too. Every chunk needs Write and Append on the note and Append to on
    its record.
  - Give the notes in your test data the note text `*WEB*` when a page downloads or deletes them through this API, also
    notes in a kept state that an earlier version uploaded. Without it the answer is `FU00010`, and the finding
    `FILE_API_NOTE_MARK_MISSING` names the note. For the older state, 1.0.1 changes this, see above.
  - Read `ErrorCode` and `Message` of a refused chunk, download or delete. An unknown note answers `FU0002`, a note that
    belongs to no record `FU0003`, a file type that is not accepted `FU00021`, and a note without its file 404 `FU00012`.

#### Dataverse operations

- To act as the user that a portal with enhanced authorization maps a visitor to (`CallerObjectId`, `MSCRMCallerID` or SOAP
  `CallerId`), an application now needs `prvPortalApplication` beside `prvActOnBehalfOfAnotherUser`, as online. An application
  with System Administrator works without a change. For another role that `dataverse.applications` names, add
  `<RolePrivilege name="prvPortalApplication" level="Global" />` to the role in your Solution; online, the standard roles
  System Administrator and Portal Application User hold the privilege. Without it the answer is 403 `0x8004d24b`, for a person
  always. Without `prvActOnBehalfOfAnotherUser` it is 403 `0x8004a110`, no longer `0x80040220`. See
  [Impersonation](../mirage/docs/dataverse-api.md#impersonation).
- The web role memberships are `powerpagecomponent_mspp_webrole_contactset`, as online, and by the same naming rule
  `adx_webrole_contactset` for a standard site. Before, the names ended in `contacts`. Correct the address in clients. In an
  organization with several sites the sets hold the memberships of all of them. Rows of a data pack need no mapping for it.
- On an enhanced site, web roles that a supplied state assigns in `simulator.contactRoles` count too when a Solution has the
  contact table or the site names the membership table. Before, an empty table hid them and the contact had no role.
- **A many-to-many link needs Append and Append To on both tables**, as recorded, over the Dataverse Web API and for a plug-in
  that runs as a user, also to remove the link. Before, one right on each side was enough. Without the others the answer is
  403 `0x80040220`. Add the missing privileges to the security role in your Solution; Dataverse needs them too.
- A many-to-many table has no privileges, as online: every user reads all its rows, and a read by key answers 400
  `0x80040800`. Remove a role's `prvRead` privilege for such a table and tests that expect 403. A plug-in that
  creates, updates or deletes such a row directly gets that answer too: use `Associate` and `Disassociate`.
- A user mapping and a record filter have `statecode` 0 and `statuscode` 1, and `recordfilters` can be read. A System
  Administrator reads the site tables of every site of an organization; where a site with another data model started first, the
  answer was 403 `0x80040220`.
- The lookups of `powerpagesusermapping` have their platform names: bind and expand `siteid_powerpagesite`, `Contact`,
  `SystemUser` and `ParentCustomerId`. Before, Mirage took the column names, which Dataverse refuses with 400 `0x80048d19`.
  Where the navigation of a lookup has another name than its column, the column name is no path segment either:
  `siteid/$ref` answers 400 `0x80060888`.
- The user that enhanced authorization makes for a visitor is Read-Write and without a licence (`accessmode` 0, `islicensed`
  false), as online, where it was Non-interactive (4). Users that a state already has stay as they are. For the older
  state, 1.0.1 changes this, see above.
- A refresh or code redemption that names a resource the simulator does not have now answers 400 `invalid_scope`
  (AADSTS70011), where it answered with the sign-in's token. Register the API under `dataverse.applications`, or set
  `dataverse.graphUsers: true` for Microsoft Graph, without which a scope such as `User.Read` is unknown too.
- A SOAP request with `CallerId` or `CallerObjectId` has only the rights that both the caller and the named user hold, as over
  the Web API. Before, it had all rights of the named user. Messages for administrators and secured columns now ask both users for
  the role or the field security profile. Give the calling application the roles that it needs itself.
- One hierarchy condition (`under`, `eq-or-under`, `above`, `eq-or-above`, or the OData functions) in an `or` beside a link, a
  nested filter or an `any` now leaves out the rows that only the other part matches, as online. Inside an `any`, `all`,
  `exists` or `in` it answers 500 `0x80044150`. The finding `HIERARCHY_CONDITION_JOINED` names the table and column. Write the
  condition twice in the same `or`, or read the ids first. See
  [Record hierarchy](../mirage/docs/dataverse-contract-modules.md#record-hierarchy).
- Read a lookup in an `Entity` or `EntityCollection` output of a custom API as `_<column>_value`, no longer as an object with
  `id`. The row has its id column only when the plug-in sets it: `Entity.Id` alone is not in the answer. See
  [Custom APIs](../mirage/docs/dataverse-api.md#custom-apis).
- An app, a view and a form must be published, as online. A new app is hidden from plain reads, and a changed app, view or
  form keeps its former values in plain reads, in `ExportSolution` and in the pages of an app. After a create or `PATCH` of
  `appmodules`, `savedqueries` or `systemforms`, send `PublishAllXml`, or `PublishXml` with the `<entity>` of the views and
  forms and the `<appmodule>` of the app. `PublishXml` refuses a new app without a site map with 400 `0x80050114`: add one
  with `AddAppComponents`. A change of `statecode` needs no publish.
- `CopySystemForm` no longer writes into an existing form, as online: a `Target` with its `formid` answers 412 `0x80040237`.
  `Target` gives the id and name of the new form. To change an existing form, `PATCH` its `formxml` and publish it.
- Reading table and relationship definitions needs `prvReadEntity`, `prvReadAttribute` and `prvReadRelationship`, as online.
  The functions `RetrieveEntity`, `RetrieveAllEntities` and `RetrieveAttribute` need them too, which was not recorded.
  System Administrator, System Customizer and Basic User have the three. A caller whose roles lack one gets 403 with the
  code `0x80040220`. Add the privileges to the custom role, or give the caller Basic User too. The text names the first
  missing one, and has `ApplicationId/FullName` only for an application user:

  ```text
  SecLib::CheckPrivilege failed. User: <id>, ApplicationId/FullName: <application id>/<name>, PrivilegeName: prvReadRelationship, PrivilegeId: <id>, Required Depth: Basic, BusinessUnitId: <id>, MetadataCache Privileges Count: <n>, User Privileges Count: <n>
  ```

  Choices need `prvReadOptionSet` and managed properties `prvReadCustomization`. See
  [Queries and metadata](../mirage/docs/dataverse-api.md#queries-and-metadata).

- Include `@odata.type` on each standard-table target of `CreateMultiple`, `UpdateMultiple` and `UpsertMultiple`, or the
  request answers 400. See [bulk requests](../mirage/docs/dataverse-api.md#records-and-bulk).
- Send one `UpdateMultiple` entry per row, with its final `statecode` and `statuscode` together. For repeated rows the
  columns are merged and the first value of a column stays. A `statecode` counts only when the last entry and an earlier
  one carry it; in the last entry alone it answers 400. A `statuscode` without `statecode` must fit the stored state.
  `UpsertMultiple` merges entries of an existing row the same way and answers 412 for a new row named twice.
- A value for a file column in a portal or Dataverse Web API, SOAP or plug-in write is ignored, `null` and temporary
  upload IDs included. To remove a file, send `DELETE` to the column (on the portal
  `DELETE /_api/<set>(<id>)/<column>`) or call `DeleteFile`; a JavaScript handler uses `deleteFile`. To set one, upload the
  file to the row, on the portal with `PUT` or `PATCH` on the same address.
- Read `outputs/$value` of a `flowsessions` row and `excelcontent/$value` of a `retaineddataexcels` row. The columns hold
  files, not text.
- A new row of a table with an active business process flow gets an instance of that flow. Remove code that made one: a
  second instance answers 204 with the ID of the first. A move is refused with 400 `0x80060458` for a stage of another
  flow (before, `0x80040203`) and with `0x80060377` for a finished instance, and `SetProcess` starts another flow.
- `SendEmail` ends the subject with the `TrackingToken` you send, or with a new one when you send none or an empty text,
  and cuts the subject to 255 characters in all. Allow for it in tests and queries.
- A missing column in an elastic delta entry is empty. A client of an elastic delta link accepts the same ID as changed
  and deleted, or deleted twice, in one answer.
- `AddToQueue` answers the same `QueueItemId` for a record again. Do not expect a new ID.
- An `Upsert` with an existing `Id` and an unknown key value, or an unknown `Id` and an existing key value, is refused.
  Send only one of them, or matching ones.
- An action or function whose only output is an `EntityReference` answers the row itself; a null one answers 204. Read the
  key column, for example `body.x_rowid`, not `id`, `logical_name`, `name` or the output's name. With
  `odata.metadata=full`, a reference beside another output answers 500; ask for minimal metadata.
- The stored result of a custom API call with `Prefer: respond-async` holds a reference as `@odata.type` and the key
  column, without `id`, `logical_name` and `name`. Every output, also a lone entity, is under its own name and in the
  order of the outputs. Read the key column.
- The AI Builder and AI function messages answer as an organization with AI Builder: `IsPaiEnabled` answers true, a model
  without `msdyn_activerunconfigurationid` refuses `Predict` and the like with 400 instead of 403, and an empty text gets
  [the platform's answer](../mirage/docs/service-fixtures.md). Set `ispaienabled` of the `organization` row to false for
  the earlier answers.
- A custom API or process action argument that names no key of its row is refused with 400 `0x80060888`. Pass the key
  column, an alternate key or `@odata.id`.
- A custom API step or handler that tests whether an optional parameter was sent compares its value with the default or
  `null`. A check for a missing parameter does not tell.
- A custom API whose plug-in type has nothing local to run now answers 501 instead of 200 with empty outputs. Add the
  assembly's `.dll` (or `pluginAssemblyBuilds`), or a `customApis` or `pluginTypes` handler.
- `ImportSolution` and `ImportSolutionAsync` now refuse a custom API whose plug-in type is neither in the organization
  nor in an imported zip, with the status, code and text of Dataverse (400, 404 or 500). Add the assembly to the zip or
  register it first.
- The designer steps of a [custom process action](../mirage/docs/dataverse-plugins.md#custom-apis-and-dataverse-functions)
  run, writes included, also Assign Value steps. Remove a pack rule that models the same steps, or its changes are made
  twice. A `customApis` handler for the action replaces the steps.
- `BulkDelete` accepts only daily patterns. Replace others with `FREQ=DAILY` and an `INTERVAL`; code that expected 501
  must expect 400. Jobs saved with another pattern continue, and a monthly one that reached a short month keeps the
  shorter day. For the older state, 1.0.1 changes this, see above.
- A recurring bulk delete keeps its job: the job waits for its next date (1/10), and each run is a completed job of its
  own with its counts. Do not look for a new waiting job after a run. With a `COUNT` the job stays In Progress (2/20)
  until its last run; a pause makes it wait (1/10) until you resume it.
- Resuming a waiting bulk delete starts it at once, also before its date. To keep the date, send no resume. A bulk delete
  that was paused while it waits does not start on its date until you resume it.
- Reads of `asyncoperations` no longer return `submission`, a column of Mirage's own.
- A refused state change of a system job answers the code of its target state, such as `0x80044167` for a pause. A job
  that is being canceled (2/22) can no longer be paused.
- A bulk delete job of an imported state whose stored request cannot be read fails, and Mirage starts without it.
- A bulk delete job with a recurrence pattern cannot be deleted, also when it has completed or was canceled. Cancel it
  (`statecode` 3), send a PATCH with `recurrencestarttime` alone and then delete it. A waiting job without a recurrence
  can be deleted at once.
- Look up `sdkmessageid` again by name for membership, privilege, role, routing, queue and scheduling messages. Register
  steps of `AddPrivilegesRole`, `RemovePrivilegeRole` and `ReplacePrivilegesRole` on `AddPrivileges`, `RemovePrivilege`
  and `ReplacePrivileges`.
- `Book` of an appointment without times answers `0x80040275`, and one that ends before it starts `0x80040203`, instead
  of `0x80060914`.
- Send `scheduledstart` and `scheduledend` with each appointment in `Validate`; it no longer reads the stored times.
- `Reschedule` of an appointment to an end before its start answers `0x80040203` instead of `0x80060914`.
- The [add-on messages](../mirage/docs/dataverse-api.md#add-on-messages) answer missing rows, missing solutions and blank
  values as Dataverse does. For example, `Dequeue` on a missing queue answers `0x80048d02`, and `ClearWorkQueue` there
  answers 200. Sales messages such as `WinQuote` answer 404 `0x80060888` when the project has no sales tables.
- A work queue item without a `priority` now gets 200, where it got 1, so an item with a lower number is served first.
  `EnqueueWorkQueueItem` always answers `workQueueItemRecord`, and `Dequeue` answers lookups as `_<name>_value`.
  `AddWorkQueueItemProcessingHistoryEntry` refuses an `expando`; send a `workqueueitem`.
- `Now` in a calculated column is cut to whole seconds and is the same for every row of an answer.
- On a table with enforced status transitions, only an update that names `statecode` and `statuscode` is checked. A status
  that is not allowed, also the current one, answers `0x8004f00e` with the text of Dataverse. `statuscode` alone is stored,
  and `IsValidStateTransition` answers `null`. Correct tests that expect a refusal for `statuscode` alone.
- An update that empties the parent of a business unit answers 204 and leaves the parent, as in Dataverse. Before, the unit
  became a second root.
- `Book`, `Reschedule` and `Validate` find conflicts only when the organization has the `commitment` table. Add it if your
  tests need conflicts.
- `Reschedule` of a series with new times or a new pattern makes new instances with new IDs; finished ones of a begun
  series move to a second, canceled series with the same `groupid`. Read the instances again.
- `DeleteOpenInstances` cancels the series and deletes all instances after `SeriesEndDate`, whatever their state. Copy
  those you want to keep first.
- A new recurring appointment gets its first 15 instances at once and the others from a system job, up to 12 months
  ahead. Remove `CreateInstance` calls that only filled a new series: it refuses a series whose instances all exist
  (400 `0x8004e10b`).
- A deleted instance of a series is not made again until `Reschedule` gives the series new times. `CreateException`
  answers the `id` of the instance, and a date without an occurrence answers 500 `0x8004e109`.
- Security, team, role, queue, work queue and scheduling messages check the caller's own rights, and a caller below an
  administrator gives only privileges it holds. An impersonated request reaches a shared row only when both users reach
  it. Grant the missing rights or shares.
- Manager hierarchy now needs the privilege of the operation on the manager's own roles. Give the role Write where a
  role test relied on a manager updating a report's row with Read alone.
- `RetrievePrincipalAccess` for a disabled user and the first request of a plug-in service for one are refused with 400
  `0x80040225`. Enable the user that such a plug-in names, or name another one.
- A create is tested against the owner of the new row: a member whose Create comes only from a Basic team role with team
  privileges only is refused (403 `0x80048306`) without an owner or as its own owner, on every write path, and nothing
  is stored. Name the team in `ownerid`, give the role member inheritance (`isinherited` 1) or assign it to the user.
- A user or team that cannot read a table is refused as the owner of its rows (403 `0x80040299`, 400 `0x80042f0a` for a
  team without a role), also when a plug-in names it. Give the owners in your data a role with Read on the table.
- Naming `ownerid` no longer needs Append, or Append To on the user or team. A create needs a Create privilege that
  reaches that owner, and an update needs Assign only when the owner changes. For a role that must not create rows for
  others, set Create to Basic depth; leaving out Append or Assign no longer refuses such a create.
- Any other lookup in a Dataverse write needs Append To on the table it points to, which a refusal names first, and Append
  on the written table. This now also applies to a Web API update and to the service of a plug-in that runs as a user. Give
  such roles both privileges.
- A refused row answers with the platform's text: "user with id ... does not have ...Access right(s) for record with id
  ...", the Access Checker link and the details. Change tests that match the earlier "Principal with ID" text.
- A move to another business unit removes the user's direct roles and replaces its default team; a system job (operation
  type 95) then moves the rows to the new unit without changing `modifiedon`. After a move, assign a role that was
  created in the new unit; a role of another unit is refused with `0x80041409`.
- Run `GenerateSharedLink` again for links made before the upgrade or taken from a state export.
- Business units, accounts, contacts and users refuse a parent that makes a loop. Correct such data.
- `SendEmailFromTemplate` refuses an email that is completed, canceled or sent (405 `0x8004023b`), and the subject and
  description of such an email cannot be changed. Use a new email.
- Operations of Microsoft's Web API reference that are not simulated, such as `CloseIncident`, answer 501; other names
  answer 404. Update tests that expect another status.
- A SOAP client that reads the XML itself finds no `i:type` on the `ExecuteResult` of a generic `OrganizationRequest` or
  on plain responses inside `ExecuteMultiple` and `ExecuteTransaction`. Read `ResponseName`. The items of an
  `ExecuteTransaction` are in the `http://schemas.microsoft.com/xrm/7.1/Contracts` namespace. An SDK client needs no
  change.
- SOAP answers leave out columns without a value. Check `Entity.Contains` before you read one.
- `ExportRetainedData` needs FetchXML with `datasource="retained"` and answers 400 `0x80040265` without it, or when the
  state holds no retained rows. Add the attribute to the FetchXML.
- Send both `scheduledstart` and `scheduledend` when you move an appointment.
- The `managedidentity.subjectscope` label of value 1 is `EnviornmentScope`, as the table reference spells it.
- `TriggerServiceEndpointCheck` accepts contracts 7 and 9. Update a test that expects the refusal.
- When [comparing Dataverse responses](../mirage/docs/dataverse-api.md#record-and-compare-web-api-responses), expect
  generated IDs, timestamps and ETags to differ between runs.
- A SOAP answer returns a multi-select choice column as `OptionSetValueCollection`, not as comma-separated text. Update
  tests that compare that XML.

#### SQL endpoint

- A System Administrator gets the stored values of masked columns over SQL. Test masking in SQL with another caller.
- Money, decimal, bigint and date columns compare, sort, group and add up as numbers and times, not as text. Check queries
  and tests that relied on the text order.
- Refusals have the numbers of Dataverse. Tests that expect 102, 156, 174, 195, 207 or 208 now get 40000, with the reason
  in a JSON message; tests that expect 241, 242, 245, 8114, 8115 or 8134 get 40001. A zero-width space follows the word
  "statement" in the text, so compare the number or a part of the text.
- `CHECKSUM_AGG`, `GROUPING`, repeated column names, columns without an alias, `ROW_NUMBER`, `INTERSECT`, `EXCEPT`,
  `OFFSET ... FETCH`, `UNPIVOT`, aggregates with `OVER`, `SET` options, hints and `IF` are accepted now. Remove tests that
  expect them to be refused.
- Every error text ends with a line `RequestId: TDS;<guid>;<n>` and a line with the time. Compare the first line.
- `SELECT *` returns the columns in the order of their names, with `<lookup>yominame`, `<column>name` of yes/no columns and
  other columns that Dataverse adds. Read a column by its name, not by its position. `owneridtype` is a number (8 for a
  user), and `owningusername` and `owningteamname` do not exist.
- Money and decimal columns arrive as `decimal(38,17)`, texts as `nvarchar(max)`, `versionnumber` as text. Check code that
  reads the type or the number of decimal places.
- `CHECKSUM` and `BINARY_CHECKSUM` give the values of Dataverse, for texts, numbers, dates and GUIDs. Replace checksums you
  stored from an earlier version.
- `activitytypecode` of activities and `objecttypecode` of notes are numbers over SQL. Compare with
  `activitytypecodename` and `objecttypecodename`, or with the object type code.
- A number with 22 or more digits before the point is refused with 40001 "Arithmetic Overflow.". Cast such a number to
  text.
- With the endpoint switched off a login succeeds and the query is refused with 40000. Check the first query, not the
  login (18456).
- Date and time columns reach the client as `datetime2(7)`, not `datetime`. Check code that reads the column type.
- A login without a valid token says "Login failed: ...", not "Sign-in failed: ...". A disabled user and a user who is
  not a member still get "Sign-in failed: ...".

#### Plug-ins, flows and companions

- **Teams, Outlook and Mail actions that only send are captured in the outbox by default.** Before, a flow with such an
  action needed a pack or another provider for the connection. A row flow that stayed a placeholder only for that reason
  now runs when its rows change. Nothing is sent. A pack or another provider that you configured stays in use. An entry
  for the logical name of a connection reference now also counts when a deployment binds a connection ID that has no
  entry; the entry of the ID comes first. To stop such a flow, set its mode to `placeholder` or `disabled`. See [when a
  project needs an entry](../mirage/docs/messaging-and-outbox.md#connector-send-actions).
- When a portal request links or unlinks a row through the collection of its parent, the Update of the child row now runs
  as the portal's application user, with `IsPortalsClientCall` true. Before, `UserId` and `InitiatingUserId` were the
  visitor's contact. Check steps on Update that compare the user or skip portal calls.
- A Power Pages flow whose Response has no body now answers the page 200 with an empty body, as online, where it answered
  `{}`. Give the Response a body, or let the page accept an empty answer before it parses JSON.
- The flow action "List rows" now fails with 400 `0x80060888`, as online, when `$filter`, `$orderby`, `$select` or `$expand`
  names a column or navigation that the table does not have. Before, a filter on it gave no rows. Correct the name, or add
  the Solution that brings the column.
- `ImportSolution` now registers the plug-in assemblies, types, steps and images of the zip. Before, they were only kept for
  the export. As in Dataverse, `PublishWorkflows` true
  [enables every step of the zip](../mirage/docs/dataverse-plugins.md#plug-in-steps-of-an-import) and false
  disables it, also a step that is already there. Enabled steps then run as those of a Solution source do; the import
  itself runs no code. If imported steps must not run, send false or set
  [`uploadedAssemblies: placeholder`](../mirage/docs/dataverse-plugins.md#uploaded-assemblies-run-by-default). An assembly
  above 16 MB or in another isolation than Sandbox is refused, as an upload is.
- Remove an assembly from the plug-in package when the plug-in embeds its own copy and loads it in an
  `AppDomain.AssemblyResolve` handler. The file of the package now wins in any version, as online, and the handler is asked
  only for an assembly the package does not have ([versions](../mirage/docs/dataverse-plugins.md#uploaded-assemblies-run-by-default)).
- Build the plug-in assembly of an uploaded plug-in package with a `TargetFrameworkAttribute`, as every SDK build does.
  Without it the upload answers 400 `0x80040265`, as in Dataverse.
- A server logic file that uses the `delete` operator no longer runs, as on a hosted site. Look for
  `SERVER_LOGIC_DELETE_REFUSED`, which names the file and the line, and set the property to `undefined` instead.
- `RetrieveMultipleRecords` of server logic no longer applies `top` of FetchXML and returns all matching rows, as a hosted
  site does. Use `count`, or OData `$top`. `top` beside `page`, `count` or `returntotalrecordcount` answers 500, not 400,
  and a query that starts with `?$` answers 400: leave the `?` out. `Body` and `Headers` of a failure are null, so check
  `IsSuccessStatusCode` before you [read them](../mirage/docs/operations.md#reproduce-a-hosted-server-logic-call).
- Server logic now answers in the envelope of a hosted site by default. Change page scripts and tests that read the old
  one, because they would also fail online:
  - `error` is a text, not an object with `code` and `message`. A success has no `error`, and a failure has no `data`.
  - A failure of the code answers 400, not 500, and a missing or wrong anti-forgery token on a write answers 401, not 403.
  - The connector's `CreateRecord` answers 204 with an empty `Body`: read the ID from `Headers.entityId`. Rows also carry
    their key and `@odata.etag`.
  - `InvokeCustomApi` with an unknown unbound name answers 400, not 404, and a bound POST needs a table permission with
    create.
  - A file that contains `function (` does not run. Use an arrow or a named function.

  The reason of a failure is now a [finding](../mirage/docs/operations.md#reproduce-a-hosted-server-logic-call) with the
  name of the server logic. To keep the earlier envelope, set `observed.serverLogicResponse: local`. From
  1.0.1 on, this setting is removed, and a configuration that states it is refused.

- `ServerLogic/AllowedDomains` alone no longer restricts `HttpClient.GetAsync` of server logic, because it restricts
  nothing on a hosted site. If your site relies on the list, also set `ServerLogic/AllowNetworkingToAllDomains` to `false`, here and
  online. A refused or unreachable call answers `StatusCode` 0, not 403 or 502, with null `Headers` and `Body`, and every
  envelope has `IsBinaryBody`. See [outbound calls](../mirage/docs/operations.md#outbound-calls-of-server-logic).
- `HEAD` and `OPTIONS` to `/_api/serverlogics/<name>` answer 406 with no body, as hosted sites do. A caller without the
  web role gets the hosted text `User does not have permissions to invoke Server Logic`. A deactivated server logic stays
  off when a Solution has an active copy. Correct tests that expect the
  [earlier answers](../mirage/docs/operations.md#calls-that-a-hosted-site-refuses).
- Creating a row in `pluginassemblies` without `isolationmode` is now refused with 403 `0x80040256`, as recorded online.
  Add `"isolationmode": 2` to scripts that register assemblies. An assembly that no package owns gets a new error text.
- The default HTTP clients of CLR plug-ins refuse external destinations. Route them to a local service with
  [`pluginOutbound`](../mirage/docs/dataverse-plugins.md#clr-plug-in-http). On Windows this also covers requests with
  their own proxy setting; remove it from a mapped request.
- When a service called by a synchronous step changes the row that step is writing, also through a `$batch`, the write
  fails with HTTP 409.
- Each Dataverse action of a cloud flow is now committed when it answers, as recorded online, and the actions of Azure
  Queues, Azure Tables and Service Bus no longer roll back with the flow's transaction, as in Azure. Do not rely on a
  flow run hiding its rows until it ends, or on a change made meanwhile waiting for it. Use a `ChangeSet` for rows that
  belong together, and correct tests that expect no message or row after a failed write.
- Plug-in steps and custom activities below a classic workflow now report the workflow's `Depth`: a step below a
  workflow that a request started sees Depth 2 instead of 1, and 3 below a child workflow. A step that ends with
  `if (context.Depth > 1) return` no longer runs below a workflow; check local data and tests that relied on it.
- A loop of classic workflows and plug-ins now ends as on the platform: a real-time loop is refused after Depth 12 with
  400 `0x80040265`, and a background loop runs to Depth 16, where its last job ends Failed (3/31, -2147204734). Tests
  that expected `0x80044182` for the request need the new values. In a background loop without a plug-in, that last job
  ends Canceled (3/32) without an error code or a message.
- The exception of a plug-in in a background workflow step now ends the job Failed (3/31, -2147220891) instead of
  leaving it Waiting (1/10). Only a step that the platform itself refuses, such as a text longer than its column, leaves
  the job Waiting with the error on it. A test that waits for a failed job must look for 3/31 after a plug-in exception,
  and for 1/10 with an `errorcode` after a refused step.
- An active classic workflow definition can no longer be deleted (400 `0x8004500f`). Deactivate it first.
- Each activation of a workflow now creates an activation record of its own, and a deactivated one stays as Draft (0/1).
  Code that reads the rows of type 2 must filter for `statecode` 1.
- `POST /_sim/api/flow-runs` answers 403 `LocalBackendPermissionDenied` with the run ID when the grants of a flow refuse
  an action. Update a script that checks for 400 `LocalFlowFailed`.
- A reset or a preset that removes a flow run while you wait for it now answers so: `POST /_sim/api/flow-runs` with 404
  `FlowRunNotFound`, and a request that waits for the Response of a waiting run with 409 `FlowRunCancelled` at once.
  `POST /_sim/api/flow-waits/<waitId>` answers 404 `FlowRunNotFound` too, not 202. Start the flow again if you need its
  result.
- A flow with an invalid `If` or `Until` condition, also on a branch that never ran, is unsupported before it runs. Fix
  the condition, mock the action or disable the flow.
- A Wait until takes only a time that ends in `Z`; write it with `Z`, for example with `convertToUtc(...)`. Wait has no
  outputs, so `outputs('Wait')` is `null`.
- An Http answer that is not `text/*` or JSON, XML and form data included, is a content object. So is a file from a custom
  connector. Read it with `string(body('...'))`, `xml(body('...'))` or `formDataValue('...', '...')`. `string()` of a file
  gives its text, not the JSON of the object.
- A Response with a missing or `null` body answers an empty body without a content type.
- A timestamp without a zone gives a result without `Z`. `float()` reads a text as .NET does: `float('1,234.5')` works and
  `float('0x10')` fails.
- `concat` reads `null` as empty text, not as the word `null`.
- An Until loop takes the status of its last iteration, also when its time limit ends it: it is then no longer `TimedOut`. The
  limit counts the waits inside it. Check a branch that runs after `TimedOut`; compare the loop's condition instead.
- `result('Scope')` has the codes of Power Automate: `NotFound` instead of `ActionFailed` for a call that answered 404, and no
  `error` for it; read the status from `outputs`. Skipped actions have an `error` and no `outputs`, so filter on `status`, not on
  the presence of `error`.
- `result()` also reads a condition and a `Switch`, with the actions of the branches that were not taken: they are `Skipped` with
  the error `ActionBranchingConditionNotSatisfied`. A `Scope`, condition, `Switch` or loop has no `outputs` in `result()`, and no
  `code` when it succeeded. In `result()` of an Apply to each, an action that a failure skipped in one turn is `Skipped`, also when it
  succeeded in the others. Check filters on `code` and `status`.
- An `Http` action that gets no answer has no `outputs`, and `actions('...')?['error']?['code']` is the code itself instead of
  `ActionFailed`. A call that takes too long is `Failed`, not `TimedOut`: change a branch that runs after `TimedOut` only.
- The actions of an Apply to each without items are now `Skipped`; `outputs()` and `actions()` of them no longer fail.
- A `ParseJson` that does not match its schema has the details in `outputs('...')?['errors']`, not in its error message.
- Expressions match property names in any letter case.
  Check flows that relied on the difference.
- An action that fails before it calls anything has its error on the action and no outputs. Read `actions('X')?['error']`
  or `result('Scope')`.
- A failing expression has the code `InvalidTemplate` instead of `LocalFlowExpression`, and error texts follow Power
  Automate. Update tests that compare them.
- A failing condition or loop names itself in its error message, and a value of the wrong type has the code
  `ExpressionEvaluationFailed`, for an Until loop `ActionUntilConditionFailed`. The actions inside a failed If, Switch or
  Apply to each are now `Skipped` in the results; until now they were missing. Update tests that compare them.
- An unknown function in a condition, a loop, a `Switch` or a trigger condition no longer stops the flow before it runs. The
  action fails, or the caller of the trigger gets 400 `InvalidTemplate`. Look for the warning `FLOW_FUNCTION_UNKNOWN`.
- A caller whose request does not meet the trigger conditions gets 202 without a body, not `{ runId, status }`. A condition that
  gives a text counts as not met; until now it was an error.
- `greater`, `less` and their `OrEquals` forms compare two texts by language and without letter case: `less('a', 'B')` is now
  true. `equals` still tells `a` from `A`. Check conditions that compare texts of mixed case.
- A `Switch` on null, a yes/no value, a number with decimals or an object fails instead of taking the default branch. Give it a
  text, for example with `coalesce(<value>, '')` or `string(<value>)`.
- `?['name']` on a text, number or yes/no value fails the action, and so does a character read by position. Check the type,
  parse with `json()` or use `substring`.
- `json()` of a text now reads what Power Automate reads: `json('1 2')` is 1, `json('')` is null, and `[1,]` and `{a:1}` work. A
  branch that runs after a failed `json()` no longer runs for such a text; check the value instead.
- A CSV table ends with a line break after its last row, writes `True` and `False`, and has a column for every name of the rows, not
  only for those of the first one; an empty array gives an empty text. An HTML table writes `é` as `&#233;`. Update tests that compare
  the text, and drop the last empty line after `split()`.
- `json()` of `null`, a number or a yes/no value fails; leave it out there. `xml()` keeps other XML content unread, so
  content that is no XML fails later, in `xpath()` or `json()`.
- With the local Dataverse API on, an HTTP trigger limited to the organization or to specific users refuses calls without
  a valid token (401 or 403). Its callback URL has no `sp`, `sv` and `sig` any more. Send a token, or call `POST /_sim/api/flow-triggers/<flowId>` as administrator.
- The callback URL of an HTTP trigger that anyone may call refuses a request that also has a bearer token (401). Send one of
  the two. Refused calls have the codes of Power Automate, and a malformed token gets a text instead of JSON.
- `RetrieveEnvironmentVariableSecretValue` called directly, or from a plug-in, answers 403 `Access Denied.` as Dataverse does.
  Only a flow gets the secret. Move the call to a flow, or give local code the secret from its own configuration.
- In a flow, `RetrieveEnvironmentVariableSecretValue` now reads an expired secret, and a refusal has status 400
  instead of 403 or 404.
- A connector action that is refused has no `error` any more. Read the reason from `body('<action>')?['error']` and the kind from
  `actions('<action>')?['code']` (`BadRequest`, `Forbidden`, `NotFound`). `actions('<action>')['error']['code']` without `?` now
  fails, as it does in Power Automate. For a refusal of Dataverse, `outputs('<action>')?['error']` is gone too.
- `actions('<action>')?['code']` now has a value for every ended action, as in Power Automate: `OK`, `ActionSkipped` or the code
  of the failure. A condition, `Switch`, loop or `Scope` that succeeded has none. Check a condition that reads an empty `code` as
  success, and update tests that compare whole results.
- A connector action without an answer in 120 seconds is `Failed` with `BadRequest`, not `TimedOut`, and has no `outputs`. Change
  a branch that runs after `TimedOut` only. `limit.timeout` on a connector action is accepted and does not end the call.
- A flow that reads Service Bus `ContentData` as plain text needs `base64ToString()`. Text that is itself valid base64
  needs `base64()` when it is sent.
- A step that throws `InvalidPluginExecutionException` with `PluginHttpStatusCode.Conflict` answers 409 `0x80048d08`, no longer
  400 `0x80040265`. `TraceText` of a plug-in fault names the assembly, no longer the namespace of the type, and has no trace
  lines when the plug-in wrote none. A test that compares these texts needs the new ones. See
  [Pipeline](../mirage/docs/dataverse-plugins.md#pipeline).

#### Model-driven and canvas apps

- A user-local column shown as a date is stored as midnight in the user's zone. Enter again dates typed with an earlier
  release if you are west of UTC: they show one day earlier.
- Canvas formulas now add a number to a date as a date, refuse to add two dates, and always add a row with
  `Patch(items, Defaults(items), ...)` on a collection. Check formulas that relied on the old results.

#### Answers that now follow the recorded sites

Mirage now answers these cases as the recorded sites do, without a setting. The setting still exists. If you saw the earlier
behaviour on your own site, state the earlier value under `observed`. A project that already states it
keeps it and gets the finding `OBSERVED_VALUE_FORMER_DEFAULT` once. A project that states the new value can delete the line
(`OBSERVED_VALUE_REDUNDANT`).
From 1.0.1 on, all settings of this table except `webApiWriteResponse`, `contactScopeUnboundCreate` and
`webFileMimeCharset` are removed, and so are the earlier values `local` of the first and `contact-required` of the second.
A configuration that states one is refused, and `OBSERVED_VALUE_FORMER_DEFAULT` no longer exists.

| Setting                         | Default before     | Default now         | What changes and what to do                                                                                                                                                                                                                             |
| ------------------------------- | ------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webApiReadResponse`            | `local`            | `jsonnet-indented`  | Record answers are indented, with CRLF, and a whole money amount is `1000.0`. Parse the JSON; do not compare its text. Some wrong addresses answer another status                                                                                       |
| `webApiWriteResponse`           | `local`            | `portal-empty-204`  | A 204 has no `Content-Type`, and entity IDs name `/api/data/v9.1/`. Read the header `entityid`                                                                                                                                                          |
| `webApiWriteHeaders`            | `local`            | `ignored`           | A write ignores `If-Match`, `If-None-Match` and `Prefer`: a stale update is written, a create answers 204 without the row (read it afterwards), and a `PATCH` of an unknown ID answers 404 (use `POST`). `WEBAPI_WRITE_HEADER_IGNORED` names the header |
| `webApiFileDownload`            | `local`            | `portal-range`      | A download has no `ETag`, and `bytes=-N` means `bytes=0-N`                                                                                                                                                                                              |
| `webApiErrorDetails`            | `diagnostic`       | `odata-wrapper`     | A refused value answers the text of the site. The finding has the reason                                                                                                                                                                                |
| `webApiReferenceErrors`         | `dataverse`        | `unexpected`        | A bind that cannot be read answers 500, and one to a missing row 404. The finding names the property                                                                                                                                                    |
| `webApiInvalidDate`             | `invalid-format`   | `crm-minimum`       | The text for an invalid date is another one                                                                                                                                                                                                             |
| `webApiNavigationListing`       | `local`            | `by-name`           | A `$ref` of a navigation needs its own name in `Webapi/<table>/fields`                                                                                                                                                                                  |
| `webApiFieldListCase`           | `local`            | `exact`             | A `POST` or `PUT` of a `$ref` must have the letter case of `Webapi/<table>/fields`                                                                                                                                                                      |
| `webApiApply`                   | `local`            | `rows-only`         | A portal `$apply` answers one empty object for each row. Use an aggregate FetchXML query, as `WEBAPI_APPLY_VALUES_DROPPED` says                                                                                                                         |
| `portalFetchXmlAuthoring`       | `local`            | `portal-classic`    | `rowaggregate` and `datasource` in portal FetchXML have no effect                                                                                                                                                                                       |
| `fetchAllWithoutFilter`         | `modeled`          | `sql-error`         | A FetchXML join of the type `all` without a filter fails. Give it a filter                                                                                                                                                                              |
| `dataverseExpandLimit`          | `root`             | `joined`            | Every joined lookup of a wide `$expand` counts toward `QueryLinkEntityLimit`. Split a query with more than 15                                                                                                                                           |
| `contactScopeUnboundCreate`     | `contact-required` | the recorded create | The recorded creates of a row without a contact are admitted (Web API, and one case of the basic form), and the visitor cannot see the row. Bind the contact; `WEBAPI_CREATED_ROW_HIDDEN` names the column. Every other such create is still refused.   |
| `powerPagesFlowTriggerSchema`   | `enforced`         | `not-enforced`      | A flow runs with input that its trigger schema does not accept. `FLOW_TRIGGER_SCHEMA_MISMATCH` names it. Check the input in the flow                                                                                                                    |
| `pageErrorPresentation`         | `diagnostic`       | `generic-error`     | A page that fails shows the error page of the site. Read the reason in `/_sim/`; the header `x-sim-error-code` names the finding                                                                                                                        |
| `redirect301`                   | `configured`       | `temporary`         | A redirect record with 301 answers 302                                                                                                                                                                                                                  |
| `siteMarkerRedirect`            | `resolve`          | `null-reference`    | A redirect record that names only a site marker answers 500. Give it a page or a URL                                                                                                                                                                    |
| `webTemplateResponseNewline`    | `none`             | `crlf`              | A page from a web template without header and footer ends with CRLF. Trim the text before you compare it                                                                                                                                                |
| `webFileMimeCharset`            | `utf8`             | `source`            | The content type of a web file has no added charset. 1.0.1 changes this, see above.                                                                                                                                                                     |
| `azureFileResponse`             | `local`            | `hosted`            | The file API answers the ID as plain text. Read it with `response.text()`                                                                                                                                                                               |
| `liquidDecimalStringMultiply`   | `dotliquid`        | `convert`           | `times` converts a text before it multiplies it by a decimal                                                                                                                                                                                            |
| `liquidTimesDispatch`           | `dotliquid`        | `observed`          | `times` of a whole number and a text prints an error. Convert the text first                                                                                                                                                                            |
| `liquidFilterErrors`            | `dotliquid`        | `observed`          | A wrong filter call prints the short text of the site. The finding names the filter                                                                                                                                                                     |
| `liquidFilterRegistration`      | `dotliquid`        | `observed`          | `sort_natural` does nothing. Use `sort`                                                                                                                                                                                                                 |
| `liquidHtmlVoidSerialization`   | `dotliquid`        | `html`              | Sanitized HTML writes elements such as `<br>` in the form of the site                                                                                                                                                                                   |
| `liquidPathAndQueryFragment`    | `uri`              | `query`             | `path_and_query` handles a fragment as the site does                                                                                                                                                                                                    |
| `liquidRelativeQueryResolution` | `preserve`         | `root`              | `add_query` and `remove_query` start a relative path at the root of the site and drop its fragment                                                                                                                                                      |
| `liquidServiceTags`             | `dotliquid`        | `observed`          | A list, view or advanced form that is not in the export prints the error of the site, or nothing. `COMPONENT_NOT_EXPORTED` names it                                                                                                                     |

The guide now has [a table of every observed setting](configuration.md#which-settings-does-your-project-need): whether a
project needs it, on how many sites the behaviour was recorded, and what to check before you set it.

#### Projects that ran a 1.0.0 prerelease build

- Keys in `operations` of startup profiles and companion services start with `cloud-flow:`, `plugin-step:` or
  `server-logic:`; other keys are refused.
- `createSimulator` refuses `companionServices` for a portal; pass `startupProfile.companionServices`. 1.0.1 changes this, see above.
- Remove the `provider: outbox` entries of single connection IDs for Teams, Outlook and Mail: these actions are captured
  by default. Or keep one for the connector (`shared_teams: { provider: outbox }`): it applies with every deployment
  profile.
- `addProperty` of a flow expression fails for a name that exists in another letter case.
- **Changed default:** `pluginAssemblySources` without `compare` compares the content of a project whose build has a
  matching portable PDB. Before, it compared timestamps. A new checkout alone no longer warns, and a DLL that was built
  from other sources now does, which `mirage preflight --strict` counts. Rebuild it, or state `compare: time`.
- A companion with `managedIdentity` cannot also set `IDENTITY_ENDPOINT`, `IDENTITY_HEADER`, `IMDS_ENDPOINT`,
  `AZURE_POD_IDENTITY_AUTHORITY_HOST` or `AZURE_CLIENT_ID` in `env` or `passEnv`. Remove your own token setup.
- A companion that refuses calls to other hosts gets no proxy settings, not even for a proxy on loopback.
  `COMPANION_PROXY_IGNORED` names the variables. Let such a service connect to its local endpoints directly. The guard
  also refuses .NET sockets, name lookups and Node.js datagrams, and a Node.js `lookup` function that sends `localhost`
  to another address.
- An unknown placeholder of a companion service, such as `${dataverseorigin}`, now fails the start and names the
  service, the setting and the known placeholders. Write `$${name}` where the text `${name}` itself is meant, for
  example `$${longdate}`; a `$${...}` that you already use now loses its first `$`. A name in capitals, such as
  `${HOME}`, still reaches the service unchanged and is reported as `COMPANION_VARIABLE_NOT_REPLACED`.
- `command`, `readinessPath` and `readinessUrl` of a companion service now get the values of placeholders such as
  `${origin}` and `${dataverseOrigin}`. Write `$${origin}` in a command where the text itself is meant. Every other
  `${...}` in a command stays as written and is reported. `cwd`, `logFile` and rewrite prefixes refuse a placeholder.
- `convertToUtc`, `convertFromUtc` and `convertTimeZone` refuse the time zones `CET` and `+01:00`. Name the zone, for
  example `W. Europe Standard Time` or `Europe/Berlin`.
- `convertToUtc` and `convertTimeZone` fail for a local time that occurs twice when the clocks go back; until now they
  took standard time. Handle the failed action, or convert a time outside that hour.
- `sort` by a property orders texts by language and without letter case: `_`, `1`, `A`, `b`, `B`, `é`, `z`. A plain
  array of texts still sorts by code unit. Update tests that compare the order.
- `sort` by a property fails when its values have different types, also for 1.5 beside 3. It finds the property in any
  letter case.
- `iterationIndexes()` in the condition of its own Until loop fails the loop. Count with a variable there.
- A Service Bus session receiver needs `requiresSession: true` on its queue or subscription; otherwise it is refused with
  `amqp:not-allowed`. A message sent without a message ID is received with a generated one.
- A blob download link sends the file name in `rscd` as Azure does. Send a name outside Latin-1 percent-encoded, for
  example `filename*=UTF-8''...`.
- The local Blob, Queue and Table endpoints answer only programs and web pages of this machine. Use `localhost`,
  `127.0.0.1` or `[::1]` as the host name: another name, or a page of another site, gets 403 `AuthorizationFailure`.
  This includes a link to a local blob in web mail: copy the address into the browser instead.
- `mirage functions-host` answers 403 to a web page of another site and to a host name other than `localhost`,
  `127.0.0.1` or `[::1]`, also for HTTP functions. List the origin of such a page in `Host.CORS` of
  `local.settings.json`, and let a tunnel send `localhost` as the host name.
- The local identity provider answers 403 to a host name other than `localhost`, `127.0.0.1` or `[::1]`. Let a tunnel
  send `localhost` as the host name. The SharePoint fixture server refuses such names and web pages of other sites with
  403 `accessDenied`.
- The output of a companion service masks every value of `passEnv`, and in `env` also single words and numbers of six or
  more characters. List the names of ordinary settings in `plainEnv` to read them in the log.

### What changed

#### Setup, projects and settings

- A catalogue site accepts [`implicitGrant.signingKeys`](../mirage/docs/sim-administration.md#implicit-grant-tokens), so each
  site of a shared organization can have a signing key that you choose.
- Guided Setup chooses export folders, checks prerequisites and recovers an unfinished configuration on a narrow or wide
  screen. [Select existing worktrees](configuration.md#choose-an-existing-checkout-for-each-environment) per environment;
  Paqvilo reads local edits and leaves each branch in place.
- **Cancel start** in setup stops a start at any point and ends every command of it.
- Setup always sees a preview operation that is running. Before, a request at the moment its progress was saved could find
  none and begin a second one. Two setup sessions on one folder no longer begin one each: the second gets 409.
- Setup keeps comments, formatting, file permissions, YAML merge keys and aliases when you edit, and does not let two
  sessions overwrite each other. It handles empty files, number names and symbolic links, asks for a restart after any
  loaded setting changes, and can cancel a long start.
- The settings page of Setup also lists `organizations`, `sourceProfile`, `sourceProfiles`, `analysis`, `extends` and the
  keys of a project file. Each row shows and saves the values of its own file and names another file that sets the same
  key. A guided form that would copy a value of your personal file into a shared file is refused and writes nothing.
- Setup keeps the reason of a refused Start or Stop on the page, and names the real reason of a failed start when the
  project path has a space.
- A version 2 project file can set [`port`, `stateFile` and `browser`](configuration.md#port-state-file-and-browser). Two
  projects whose `stateFile` lies in one folder are refused with 409 `StateFolderInUse`.
- A [personal `<name>.local.yml`](configuration.md#personal-project-settings) beside a version 2 project file is merged
  over it. New projects ignore it in Git.
- The package contains JSON Schemas for catalogues and project files in `schemas/`, so editors complete settings and mark
  unknown keys.
- The configuration schemas mark more values that the reader refuses: `logFile` paths, `operations` keys and modes, and
  the names, IDs and environment references in companion services, startup profiles and `providers`. A value that an
  editor now marks failed to load before too.
- `mirage.startupTimeout`, `mirage.preStart` and `mirage.nodeHeapMb` set the
  [start-up limit, commands before a start and the heap](configuration.md#start-commands-and-limits); `--startup-timeout`,
  `--no-pre-start` and `--node-heap <MB>` override them.
- A Solution ZIP or XML metadata file works as a Solution root everywhere.
- `solutionRoots` also takes `{ sourceRoot: ../solutions/Core }`, the spelling of `pluginAssemblySources`. It means the same
  as the plain text ([paths](configuration.md#paths)).
- A value that applies anyway, as the default or by inheritance, is listed in one information finding for each file,
  `SETTING_WITHOUT_EFFECT`, with its line. You can delete the listed values.
- `PRESET_MODE_REPLACED_BY_PROFILE` reports a `presetMode: always` that a startup profile replaces. Pass
  `--preset-mode always` to start with it.
- The guide says for each setting [when a project needs it](configuration.md#when-a-project-needs-a-setting).
- A companion service without `port` and `readinessUrl` gets a free local port, as with `port: 0`.
- Editor tasks suit Mirage-only sites, startup profiles and standalone project files, and keep their browser settings.
  `init --refresh-editor --workspace-only` works in a hand-written project, and `init --check` also names unignored
  personal files without a usable catalogue.

#### Commands

- Errors name what they are about and what to do next, a mistyped command or option names the closest one, and `--help`
  lists exactly the options a command accepts.
- Every `--json` result has `schemaVersion` and `ok`, and `--help --json` works for every command
  ([JSON documents](cli.md#output-and-exit-status)). `paqvilo dataverse --version` prints the toolkit version.
- `mirage inspect` and `lense mirage inspect` share options, help, report and errors, and work beside a broken catalogue
  when you pass `--source` or `--project`. `inspect` checks the same preset and settings as `preflight`.
- `mirage status`, `start`, `dev` and `whoami` show [what a runtime runs](../mirage/docs/toolkit-integration.md#what-status-shows)
  and say when a restart is needed. `status` lists a runtime that is shutting down as `stopping`.
- The printed stop command keeps working after you edit or rename the site. `mirage status` and `stop` also find the
  runtime of a project file with a mistake, and `stop` ends several runtimes at once.
- `mirage stop --timeout <seconds>` limits how long stop waits; a runtime that still runs then is not ended, and stop
  names it and exits 2.
- `mirage status` and `mirage stop` with `--site` now find a runtime started with `--project` and no `--site` when that
  site alone maps the project with `mirage.project`, and name it by that site (or by the project file when several sites
  map it) instead of the default site. The default site no longer selects such a runtime unless it maps the project: stop
  it with `--site` of the site that maps it, or with `--project`. The setup page shows it under that site too.
- A start of a linked project without `--site` names the site that maps it, not the default site: in its progress lines,
  `launch.scope` of `--json` and the browser target of `mirage dev`. A start without `--config` for a project that no
  site maps is named by its project file.
- `mirage stop --port` for a site no longer ends the runtime of a project that another site maps. `mirage status` and
  `stop` with `--project` work under `portals: all` and `PAQVILO_PORTALS=all` too.
- `mirage status` and `mirage stop` with `--project` and no `--site` now also find a runtime that was started for a site
  other than the default.
- `mirage demo` answers an argument error beside `--help --json` with the JSON failure document on stdout.
- `--browser-profile` selects the browser profile in every command. `lense list` prints the ports of Mirage-only sites and
  linked project files, and `mirage whoami` asks port 8787 for a site without a `port`.
- `paqvilo mirage` passes Node options such as `--import` to the program it starts. JSON files and `.env` may start with a
  byte order mark, and `mirage whoami --url` accepts an address without a scheme.
- Ctrl+C, a closed terminal or a killed command ends the runtime cleanly with its companion services and dev servers. A
  slow stop says what it waits for, and the next start cleans up after a killed runtime.
- On macOS and Linux, companion services, `preStart` commands and Code App dev servers end within a few seconds when the
  runtime itself is killed. A `preStart` command, companion service, Code App dev server or bounded stage also ends when
  its owner is killed at the moment it starts it; before, it could keep running unnoticed.
- A runtime that runs out of heap memory at start reports advice and its log file.
- Printed commands can be pasted into Command Prompt, PowerShell, Git Bash and POSIX shells, whatever characters a folder
  or file name has.
- Ctrl+C while `mirage dev` starts several portals ends the session and stops the portals that already run. With several
  portals it also starts the Code App dev servers of their projects.
- Paqvilo reads `--use-env-proxy` and `NODE_USE_ENV_PROXY` as Node.js does, and requests to local runtimes never go
  through the proxy. `mirage whoami` gives a busy Mirage up to 15 seconds to answer.

#### Lense

- Inspect a selected element, compare sources and return to the originating control with the keyboard. Each panel tab
  keeps its own search. The [Lense guide](lense.md) explains when a change can be applied in the browser and when it needs
  deployment. Actions on a live portal can still change live data.
- A changed template line is laid over the right place only, also with Liquid values, repeated lines and loops, and the
  panel says when it is not applied.
- Downloads, redirects and very large files pass through without closing the browser, long pages are rewritten much
  faster, and renamed files are picked up.
- The panel keeps its state after a download or a stopped navigation and stays usable beside page modals. Saved styles
  also update frames and web components, and nested or cut-off credentials are redacted.
- A changed page title shows in the browser tab of a live page also when the title is short ("Home", "QA") or holds a dash, a
  Greek or Cyrillic letter, an emoji, a no-break space or a line break. Before, the tab kept the old title without a
  message. A web link name or snippet that the page writes with character references, for example in a tooltip, changes
  too. You do not need to do anything.
- Source inspection works when the selected deployment profile maps no Pages file.
- With Lense on a local Mirage, Inspect names the source file of page copy instead of the page shell, and local markup
  changes are laid over.
- The Overrides list calls the title of a page "Page title".
- Two tabs that save custom commands at the same moment keep both saves, or report the conflict when they changed the same
  command. Before, the second save could overwrite the first one without a message. Favorite, hidden and recent actions
  of open tabs no longer replace each other. You do not need to do anything.

#### Portal pages and Liquid

- Request text, `request.url`, unpaired quotes in Liquid tags and DateOnly postbacks behave as on a hosted site. The
  [Liquid guide](../mirage/docs/liquid-parity.md#text-from-the-request-and-the-user) says which forms of request and user
  text were recorded.
- `format` follows .NET, with the separators and patterns of every culture.
- A template that includes itself reports `Nesting too deep` instead of ending the runtime, and scripts after large tables
  keep their nonce or hash.
- Repeated or simultaneous sign-ins create one contact. Sign-in pages, search filters, shortcuts, snippets and access
  messages use the page's language, and dates without a time zone are read as UTC (for times that a form posts, see
  Forms below).
- Sign-in under a nonce Content-Security-Policy works for more page copies, and a private site without Microsoft Entra
  sign-in reports `PRIVATE_SITE_ADMISSION_NO_PROVIDER`.
- A private site sets no visitor cookie with the refusal of an address, and no site sets one with the refusal of another origin.
- Grids, charts, header notifications, site search and portal chart views handle more real data without failing.
- `localResources` loads local files or stand-ins for external scripts, style sheets and frames, also ones that page
  script inserts, with or without `confinePortalPages`. `standIn: telemetry` covers the telemetry loaders.
- A `pages` entry of a deployment profile can be a module that computes patches, and a profile can hold web file content
  as `filecontent: { text }` or `{ base64 }`.
- With the SharePoint integration off, the document services answer a missing record, and a delete for a record the visitor
  cannot read, as recorded on a hosted site: the first with 500, also on the list, the second with "not enabled". This is
  for a signed-in visitor with all rights on the table and on document locations. With all rights on the table in Contact
  scope, on a site without permissions on document locations or documents, the list answers `AccessDenied: true` before
  the "not enabled" answer. Any other visitor gets the same refusals as before. Before, a visitor who does not read the
  whole table got the permission answer, and a list for a missing record
  answered 200 with `AccessDenied: true`, also under Global scope. Add files for a missing record answers
  "PrimaryIdAttribute can not be null.". Correct a test that expects the old answers. The [SharePoint
  guide](../mirage/docs/sharepoint.md#power-pages-document-control) lists the answers.
- Edits of portal content reload quickly, without reading the Solutions again or saving state. Pages keep answering during
  a full reload, `lastReload` names its scope, lost or delayed file events no longer miss a save, and every export change
  that matters triggers a reload.

#### Forms

- Check lookup views, many-to-many subgrids and responsive forms against your export.
- File and image columns of a form can be chosen, replaced and deleted, and are saved with the record. Attach File handles
  refused files, several files and the `json` form transport. It refuses a file over the form's size or of another type in
  the page, names each refused file with its reason, and disables Submit while an opened file goes up (before the server
  has opened a file, Submit works and leaves it out). As on a hosted site, choosing a file over the column's size on an
  edit form whose column has a file removes that file at the next Submit. Correct a test that expects the file to stay.
- A form that refuses a script block shows the message in a danger paragraph with a warning icon, as on a live
  site, and the panel of a multistep form has no close button. Other markup is stored as posted: encode it where a page
  prints it. A list item that is italic as a whole gets the class `ck-list-marker-italic` from the rich text editor. The
  [forms guide](../mirage/docs/forms-lists-parity.md) names the calendar of a list, which shows it as markup.
- With `Site/DisableFormDataSafeHtmlValidation` false a form saves only the markup that a live site was seen to save, and
  refuses unknown elements and the rich text editor's own markup. `RICHTEXT_REFUSED_BY_SAFE_HTML` names the columns whose
  editor cannot save. A script address that is only text is saved.
- The rich text editor takes a text or PDF file through File Attachment, and a pasted text file, and links it in the text.
- A form stores the file of a file column before the record, and the file now runs the `Update` plug-in steps on its own. The
  `Update` of the record no longer names an unchanged single line of text. Check steps that expect that column in `Target`.
  A deletion follows the file id that the page posts, as on the hosted site: with the id of another row's file, that file is
  deleted when the visitor has every right on the row. The finding `FORM_FILE_OF_ANOTHER_ROW_DELETED` names such a case.
  See [file and image columns](../mirage/docs/forms-lists-parity.md#submission).
- Refused values show the form again with the message and the entered values. Associations of several rows are all or
  nothing, and subgrid records keep their parent.
- A lookup value that a form cannot bind names the column, the table and the candidate relationships.
- A user-local column reads a posted time without `Z` in the visitor's time zone: pages write the cookies
  `timezoneoffset`, `isDSTSupport` and `isDSTObserved`, and the server answers them with `timeZoneCode`, as a hosted
  site does, also on the sign-in redirect of a private site. It chooses a code for the offsets for which a hosted site
  chooses one, and none for any other. A client without these cookies gets UTC. With a `timeZoneCode` that names no
  zone, the form refuses the dates and saves nothing.
- After a post a form keeps the date text that was posted, also a refused one; a new page shows the saved date.
- A timeline comment takes several files, and its dialog shows the texts of the form and the reason of a refusal. As on a
  live site, a good file beside one that is too big stores the comment although the answer is 500.
  [Files of a timeline comment](../mirage/docs/forms-lists-parity.md#notes-and-the-activity-timeline) lists the answers.

#### Portal Web API and queries

- A table permission that names a relationship of the platform's own tables, such as `account_parent_account`, works without a
  Solution that contains it. It was reported as unresolved and granted nothing.
- Distinct queries can page by cookie when the row keys are unambiguous, and paging by an empty text no longer repeats
  rows.
- Masked columns answer as Dataverse answers them, and the knowledge searches do not reveal their values. The masking
  rules of a Solution are [imported](../mirage/docs/dataverse-api.md#security-messages-and-field-security), with their
  links read from the folder of their rule, as Dataverse exports them.
- The error of a FetchXML join over the local row limit names the link and `FetchJoinRowLimit`, which a project can set.
  Other `platform` link and condition limits apply too.
- `analyze` reports `PP-API-005` when a Web API field list names a navigation property only in another letter case.
- The [contact access example](../examples/implicit-grant/README.md) shows how to verify a portal ID token and check a
  contact's permission.
- A portal `fetchXml` read answers the name of a file (`<column>_name`) when column permissions allow it. In a list read
  with `$select`, the first row decides: with a file there, every row has the name, `null` without a file; else no row has
  it. The first related row decides so for an `$expand`. Check the file column itself for a missing file. See
  [file and image columns](../mirage/docs/dataverse-parity.md#portal-web-api-file-and-image-columns).
- In the Dataverse Web API, the first row of a page decides whether an expanded row carries the name of its selected file,
  as it does for the rows of a list. If your code reads `<column>_name`, add it to `$select`. See
  [file names](../mirage/docs/dataverse-parity.md#file-names-in-the-dataverse-web-api).
- A `PUT` or `PATCH` of a file column with an empty body answers 400 `0x80060888` in the Dataverse Web API and keeps the
  file. To remove a file, send `DELETE`. The same request to an image column answers 204 and removes the image; Mirage
  answered 400 when it was sent as `application/octet-stream`. Send no empty body when the image must stay. The token of
  an unfinished upload as the value of a file column answers 400 too.
- In the Dataverse Web API, removing an image, putting one into an empty column and committing a chunked file upload now
  run the `Update` plug-in steps. A step that fails refuses the request. An image that replaces another one runs none and
  keeps the row version and `modifiedon`. The portal's `PUT` and `DELETE` of an image do the same. Check steps and tests
  that relied on the old behaviour. See
  [files and images](../mirage/docs/dataverse-api.md#files-and-images).
- The `PUT`, `PATCH` and `DELETE` of a file column in the Dataverse Web API run the `Update` steps too. A file that replaces
  another one runs them twice, first with null and then with the new file id. Do not take the first one for a removal.
  The portal's `PUT` and `DELETE` of a file run them as well. No `PreValidation` step runs: check files at `PreOperation`. The finding
  `PLUGIN_STEP_FILE_COLUMN_NOT_RUN` names a step that would never run.
- In Dataverse Web API `fetchXml`, a file column in a `matchfirstrowusingcrossapply` link answers only the name of the
  file, as `<column>_Name`, and an alias on it answers 500 `0x80044150`. `<column>_name` of an elastic row is null.
- When `Webapi/<table>/fields` names a file column alone, a portal `fetchXml` read with `<all-attributes/>` or without any
  attribute answers 403 `90040101`. Name the attribute. See
  [file and image columns](../mirage/docs/dataverse-parity.md#portal-web-api-file-and-image-columns).
- A Liquid query can join a child table to the parent that grants it no Read, `comparePermissionModels` follows this, and
  the guide states how aggregates count under permissions.
- The portal Web API answers 500 `9004010A` to `top` beside `count`, `page` or `returntotalrecordcount`, and now accepts
  `count="0"`. Liquid ignores any whole number in `top`, and prints "Input string was not in a correct format." for
  another text in `top` or `count`.
- A grouped Liquid `fetchxml` query without an order now returns its groups sorted by their value, as the portal Web API
  does.
- The portal Web API answer to a `fetchXml` read names the joins that table permissions add
  (`@generated_alias_<table>_<n>.OData.Community.Display.V1.CurrentEntityField`), as the hosted site does.
- Plug-in steps see the query of a portal OData list under several table permissions without `$filter` in the hosted
  form, without an extra outer filter.
- `PERMISSION_LINK_BUDGET_EXCEEDED` is reported once for each read that fails. A relation of a record, an `entityview`, a
  form, a subgrid, a lookup dialog and a download gave no finding, and Liquid `fetchxml` gave two. Correct a test that
  adds up `count`.
- `FETCH_JOIN_LIMIT_EXCEEDED` is reported by every portal read that passes `FetchJoinRowLimit`, once for each read. Its
  field `readTable` names the table that was read. Repeats are one entry with a `count`.
- A list, subgrid, lookup dialog, calendar, download or timeline whose read fails is now listed in the diagnostics with the
  code and the text of the error. Before, only its answer had them. Correct a test that expects no diagnostics there.
- A plug-in step on a portal OData list sees the `$filter` of the request as the hosted site sends it: a single condition
  without a filter of its own, and `startswith`, `contains` and `endswith` as `like`. The list then also answers the key and
  the ETag of each row, which it left out for a table with such a step.
- Two table permissions with the same parent permission and the same relationship each add their joins and their condition to a
  query, as on the hosted site. Mirage merged them, so a query near the limit of 15 joins can now fail. Remove the
  repeated permission.
- Several table permissions over many-to-many or one-to-many relationships no longer multiply the rows that Mirage joins, so
  such a read does not pass `FetchJoinRowLimit`. An aggregate still counts each combination, as the hosted site does.
- `PERMISSION_LINK_BUDGET_EXCEEDED` names the permissions that add the same join (`repeatedJoins`) and the join limit
  that was passed (`setting`). With `fetchLinkBudgetError: reported-counts`, the text for a query with too many joins
  stops counting at the first join over the limit, as Dataverse does; the error details keep the full counts.
  For a query whose own joins pass the limit, the finding says so. It no longer advises to replace permissions.
- The `@odata.nextLink` of an expanded collection carries the filter of the table permissions, and a many-to-many
  expansion has that link too. The hosted site refuses this link with 403, and so does Mirage. The new finding
  `WEBAPI_COLLECTION_ADDRESS_REFUSED` says how to read the rows instead: list the child table with a filter on its lookup.
- A `/_api` request whose path or query string has more than 4,096 characters, as sent, is answered 404 with an empty
  body and the headers that a hosted site sends then; Mirage answered it. The finding `WEBAPI_ADDRESS_TOO_LONG` names
  the length and the part: select fewer columns or send several requests. Live mode still sends such a request to the
  connected site.
- On a JSON.NET portal a `DELETE` of a row with a query parameter that the Web API does not read answers 400
  `9004010B`, as a read does, and deletes nothing. Remove the parameter.
- A Liquid `{% fetchxml %}` query over a limit of links by itself prints nothing at the tag, and each use of its results
  prints the invocation error, as a query does that table permissions push over the limit. The tag printed the reason.
  Read it in the `PortalQueryAdmissionFailure` finding.
- The portal Web API answers 500 `9004010A` to a `fetchXml` query with more than 15 joins, or more than 27 joins and filter
  links, of its own. It answered 400 `9004010D`, which stays for a query that only table permissions push over the limit.
- With `odataPermissionQueryPipeline: "native-classic"`, a list whose query is not recorded is answered by the `modeled`
  pipeline and reported as `ODATA_PERMISSION_QUERY_MODELED`. It answered 501, for example for a table with two permissions, for
  `not (...)` in `$filter`, or for a path of a lookup and a many-to-many relationship, which it called cyclic. The [refusals that stay](../mirage/docs/dataverse-parity.md#odata-permission-queries) are
  listed in the guide.
- An OData list of a table whose Parent permission leads over one many-to-many relationship to a Global permission now
  sends the recorded query for a signed-in visitor, also to plug-in steps. The rows are the same: each row with a link
  once, none without a link.
- The Excel download of a list or a subgrid shows no more than its grid. A request that named a column outside the view as a
  number got its stored value, and a masked whole number was written unmasked in the standard data model.
- A list and its downloads show the masked text of a masked whole number instead of `NaN`.
- A visitor with a Parent table permission can create a row through the collection of its parent
  (`POST <set>(<id>)/<navigation>`) and remove an own row from it (`DELETE <set>(<id>)/<navigation>(<child id>)/$ref`).
  Mirage answered 403 to both. For a parent out of reach the create now answers 403 `90040103` with the name of the parent
  table.
- The create through the collection of a parent checks the table permission on the parent only, as recorded on a hosted site
  for a signed-in visitor and a parent under the Contact scope, for a parent under a Global permission with all
  rights, also without a sign-in, and for the Account case below. In other cases it needs the rights on both tables. Give the web role for anonymous users
  no Write on a table whose child rows such visitors should not create.
  The finding `WEBAPI_COLLECTION_CREATE_UNCHECKED` reports a row that the visitor's permissions on its own table do not allow.
- The create through the collection of a parent needs Write on the parent, not Read or Append To. The removal of a child
  through its `$ref` needs Append To on the parent and Append on the child, not Write on one of them or Read on the parent
  (recorded on a hosted site for the same case).
- A portal Web API `PUT` of a lookup's `$ref` now moves an own row also to a parent that the visitor cannot reach, as a hosted
  site does for a Parent permission directly below a Contact one, both with all rights, or with Read and Append on the parent
  and Read, Write and Append To on the child. Mirage answered 403. A `PATCH` with
  `@odata.bind` still refuses it. The finding `WEBAPI_REFERENCE_TARGET_UNCHECKED` reports such a move. If the row must stay
  with the visitor's own parents, do not give their web role Write and Append To on its table.
- `DELETE <set>(<id>)/<navigation>/$ref?$id=…` answers 400 `9004010D` and keeps the link when `$id` is percent-encoded or
  relative, as the portal does. Write the absolute address without `encodeURIComponent`, or use the form with the key of the
  child.
- A portal Web API `DELETE` of the `$ref` of a lookup or of a one-to-many link asks `Webapi/<table>/fields` for no name.
  Mirage answered 403 `90040101` unless the navigation or the lookup was listed, also with `webApiCollectionUnlink:
lookup`. Do not rely on the fields list to keep a link; the table permissions decide.
- A create in a table and a change of a row through the portal Web API with a query parameter that the Web API does not
  read answer 400 `9004010B` and write nothing, as a `DELETE` does. Remove the parameter.
- A portal Web API `PUT` of a file column with another `Content-Type` than `application/octet-stream` answers 400
  `9004010D` (`0x80048d19`) and stores nothing. Send the bytes as `application/octet-stream`.
- A write to a `/_api` path with `<`, `>` or `&` answers the 500 page also without the request token and also before the
  table name.
- A signed-in visitor can create a row through the collection of a parent under an Account permission without Create on
  either table, when that permission and the Parent permission of the child table, each their only one on its table, have every other right, as on a hosted
  site. Mirage answered 403 `90040103`. If such visitors should not create rows, remove Write from the parent's permission.
- The CSV and Excel downloads of a subgrid refuse a visitor who may not read the row of the form, as the subgrid does.
- An outer join through a many-to-many relationship keeps the row of a pair whose target the visitor may not read, with
  empty columns. A Liquid aggregate over a table that the visitor may not read is empty.

#### Dataverse Web API, SDK and SOAP

- The record filters that enhanced authorization generates have the links of a hosted site: `any` only on the outermost link
  and `inner` inside it, and the intersect table for many-to-many relationships, where a many-to-many Contact, Account or
  Parent permission reached no row through Dataverse before. The row of `powerpagesusermapping` names its site in `siteid`.
  See [enhanced authorization](../mirage/docs/dataverse-parity.md).
- `observed.recordFilterDelaySeconds` keeps the security roles and record filters of enhanced authorization in their former
  state for a time after a permission changes, as hosted sites do for minutes. The default stays 0: a change applies with the
  next request.
- The site's own tables of an enhanced data model export can be read and changed: `powerpagesites`,
  `powerpagesitelanguages` and `powerpagecomponents`, with the settings of a component as JSON text in `content`. A changed
  component, for example a table permission, changes the portal and its `mspp_` row, and the other way round. The rows of
  `powerpagesusermappings` can be read too. See [the site's own tables](../mirage/docs/dataverse-api.md#the-sites-own-tables).
- Functions bound to `systemusers`, such as `RetrieveUserPrivileges`, no longer answer 404 when a Solution has a lookup to the
  user table.
- `annotations(<id>)/documentbody/$value` answers the Base64 text of the file. With a storage route it answered an internal
  reference.
- `RetrieveAadUserRoles` and `RetrieveAadUserPrivileges` refuse an object id without a user with 400 `0x80041d28`, and an
  empty one with 400 `0x80040203`, as online. The roles answered an empty list before.
- Table definitions give `IsOptimisticConcurrencyEnabled` and `HasNotes` for the platform's own tables, and the regarding
  column of a note lists every table with notes. The built-in roles name their role template.
- The account hierarchy works when a Solution contains only a part of the account table. `Under` and the other hierarchy
  conditions answered 400 `0x80047020`.
- The rows of a Solution source have `ismanaged`: true for a managed Solution, else false. Before, it was null, so
  `$filter=ismanaged eq false` found no form, view, web resource, process, plug-in step or variable of a source. `IsManaged`
  of a global choice of a managed source is true. The rows can be changed and deleted as before
  ([Solutions](../mirage/docs/dataverse-api.md)).
- `Entity` and `EntityCollection` outputs of a custom API answer as online: the entity set in `@odata.context`, `#` in
  `@odata.type`, `_<column>_value` for a lookup, annotations with `Prefer`, and free data of `new Entity()` with its types
  (Mirage answered 400). A list set to null is `[]`. A row of another table than the declared one beside other outputs, and
  `odata.metadata=full` for a row without its id column, are refused. See
  [Custom APIs](../mirage/docs/dataverse-api.md#custom-apis).
- [Create related rows](../mirage/docs/dataverse-api.md#creating-related-rows) with binds to a parent or earlier sibling.
  Multipart batches accept LF line endings, many-to-many links read and write through the intersect set and `$ref`, and a
  many-to-many `$expand` reads beside a nested lookup.
- A user can sign in with only OpenID scopes, such as `openid profile`, as with Microsoft Entra (Mirage answered
  `AADSTS70011`). The answer has an ID token; its access token is not for Dataverse.
- The local certificate authority of each organization has its own subject name, so one client can trust several. An
  existing `dataverse-ca.pem` stays valid with its old name. If a client must trust two old ones, stop Mirage, delete one
  of the files with its `.crt`, start again and trust the new `dataverse-ca.crt`.
- [Replace a note's attachment](../mirage/docs/dataverse-api.md#files-and-images) with a block upload that keeps the note
  ID. Setting an image column to `null` removes the image.
- The local [managed identity](../mirage/docs/dataverse-api.md#managed-identity-and-federated-credentials) issues tokens
  for registered applications, and refused token requests appear in the diagnostics.
- A token request gets a token for the resource it names, also with a refresh token or an authorization code. Before,
  the sign-in's resource came back, so MSAL kept it as the other resource's token. A used refresh token is no longer
  spent: it stays valid until it expires, 90 days instead of 24 hours outside single-page apps (a sign-in keeps its newest 20), so requests for two resources at the same time
  both succeed. An authorization request may name scopes of several resources and `email`, and the v1 one takes
  `resource`. A resource that Mirage does not know is refused where it was ignored: with AADSTS70011 for a `scope` such
  as `User.Read` or a bare `user_impersonation` in a refresh or redemption, with AADSTS500011 for a v1 `resource`. See
  [token behaviour](../mirage/docs/dataverse-api.md#token-behaviour).
- `dataverse.graphUsers: true` adds read-only [Graph user lookups](../mirage/docs/dataverse-api.md#graph-user-lookups)
  over `dataverse.users`. Off by default.
- `dataverse.publicOrigins` and `dataverse.publicAuthority` let your own TLS gateway reach the Dataverse API under the
  names you list, such as `https://login.microsoftonline.com` for the sign-in. Answers name the address that was called,
  so the gateway rewrites nothing. Off by default. See
  [public names](../mirage/docs/dataverse-api.md#public-names-through-your-gateway).
- `publicOrigins` of a site lets your own TLS gateway reach its pages under the exact names that you list, for example
  from another container. The administration, the setup and the apps stay on loopback. Off by default. See
  [public names of a site](../mirage/docs/runtime-identity.md#public-names-of-a-site).
- In a folder whose catalogue has a default site without a portal, `mirage start`, `stop`, `preflight` and the other Mirage
  commands take that site without `--config` or `--site`. They refused it as "not a Lense target".
- `tenants` in a catalogue runs several organizations behind one authority: the same people sign in once, and each
  organization has its own data packs, state and roles. One command starts, lists and stops the set. See
  [several organizations](../mirage/docs/toolkit-integration.md#several-organizations-behind-one-authority).
- SOAP runs `CreateMultiple`, `UpsertMultiple`, `DeleteMultiple`, `RetrievePrincipalAccess`, bulk delete, sharing, team,
  role and email requests, and `AddToQueueRequest`. An SDK client reads `ExecuteTransaction` responses.
- SOAP handles typed numbers, whole-entity updates, more custom API parameter
  types and typed scheduling responses.
- An `EntityReference` with another table's name works where the relationship has one possible target.
- `ExportSolution` writes roles, column security profiles, masking rules and their links as they are now. Before, it wrote
  them as they were imported, so an import of the export undid a change. It also writes the ones that a request added to
  the Solution with [`MSCRM.SolutionUniqueName`](../mirage/docs/dataverse-api.md#security-messages-and-field-security).
  Roles and profiles from YAML files are written to `customizations.xml`, and an emptied label of a rule is written empty.
- `isinherited` and the descriptions of [Solution roles and profiles](../mirage/docs/dataverse-api.md#users-roles-and-privileges)
  are read from a Solution source, and the descriptions are exported. Before, a role with `isinherited="0"` also gave its
  members access to their own rows. Correct a test that relied on this access. As in Dataverse, an export does not hold
  `isinherited`: set it again after an import. The finding `SOLUTION_ROLE_INHERITANCE_NOT_EXPORTED` names each such role.
- An exported role has the layout of a Dataverse export: `<IsCustomizable>`, `<IsAutoAssigned>`, `<Description>` and the
  privileges sorted by name.
- `ImportSolution` of an unmanaged role puts back the privileges, name and description of its ZIP, also over a role that you
  changed, with any `OverwriteUnmanagedCustomizations`. Before, a changed role stayed as it was. `isinherited`, and a
  description that the ZIP does not hold, still stay.
- Deleting an unmanaged solution leaves its roles, column security profiles and masking rules, with their privileges,
  permissions, users and teams, as in Dataverse. Before, `DELETE solutions(<id>)` also deleted the roles and profiles of an
  imported Solution. Deleting a managed solution still removes them. A role that another managed solution also has now
  keeps its users and teams.
- `AddSolutionComponent`, `RemoveSolutionComponent`, `ExportSolution` and `ExportSolutionAsync` accept the unique name of a
  patch from `CloneAsPatch`. Before, they answered that the solution does not exist. The exported `solution.xml` names the
  parent in `<ParentUniqueName>`, and a new patch has the description `Patch for <parent>`. The refusal `0x80048538` of a
  solution with patches now names the patches by id, not by display name: adjust a test that reads the names.
- An import and an export keep the spaces around the description of a role or profile, and in the expression and the mask
  character of a masking rule. Before, the import removed them: a rule that masks with a space then masked with `*`, and
  ` ?[A-Z]` was no valid expression. If such a rule or description was imported before, import it again.
- `ImportSolution` gives a new masking rule and a new masking column a new id, as recorded in Dataverse, also after you
  deleted them. Before, the id came from the name. Find them by name in a test. A second masking rule of the same name is
  refused with 400 `0x80072013`.
- An emptied display name of a masking rule stays empty after an export and an import. Before, it became the name of the
  rule.
- A role in a managed and in an unmanaged solution follows the last import, as recorded in Dataverse. A managed import now
  also wins over a changed role that no managed solution has, and `ismanaged` stays true after an unmanaged import. When
  the managed solution is deleted, the role is deleted too, although the unmanaged solution had it. Import the unmanaged
  solution again if a test needs the role after that.
- A solution can be imported again and again. Before, the 257th import into an organization failed with `Too many persisted
solution asset layers`, also after a restart. An organization that is full takes the next import of a solution that it has.
- An import that replaces a cloud flow replaces its definition too. Before, an export after the import still had the definition
  that a request had written.
- An update of a managed solution keeps what you changed since in a view, form, app, web resource, process, site map,
  connection reference, environment variable or its value, and updates the components that you did not change. Before, it
  replaced your change. Import with `OverwriteUnmanagedCustomizations` true to get the new version of a changed component
  as well.
- The uninstall of a managed solution no longer undoes what you changed after its import in a component that stays,
  because another managed solution or a Solution source has it too.
- **Uninstalling a managed solution now deletes more, with the data.** As recorded in Dataverse, a managed import takes over the
  unmanaged components of the same name or id, also with `OverwriteUnmanagedCustomizations` false, and its uninstall deletes
  them, although an unmanaged solution has them too: columns and tables go with their data. Before, they stayed. A table of
  which the ZIP has only a view, a form or a column stays with its rows. Copy the state before you uninstall a managed solution over components that you need. The `message` of the uninstall job names the
  tables and columns. [What goes and what stays](../mirage/docs/dataverse-api.md#uninstalling-a-managed-solution).
- An import replaces the content of a web resource that you changed by a request. Before, the changed content stayed.
- An imported role or column security profile is also a component of `Default`, as recorded.
- Uninstalling a managed solution that is a Solution source also removes the roles, column security profiles and masking
  rules of its files. Before, they stayed with their privileges and permissions.
- A reload applies changed roles, column security profiles and masking rules of a Solution source. Before, they needed a
  restart, so a role that you had narrowed kept its privileges until then.
- A masking rule whose name has a character that a folder cannot have, such as `/` or `:`, is bound to its columns after
  an import and stays in the next export. Before, the columns read null and the export lost the rule.
- What `ImportSolution` wrote over a role, column security profile or masking rule of a Solution source stays after a
  restart, until the source itself changes that part. Before, the next start put the source's version back. A state file of
  an earlier version does not hold what the source said: its first start applies the source once more, so import the ZIP
  again after the upgrade.
- A reset now removes everything that belongs to an imported Solution. Before, a view of a source that the import had
  replaced was missing after the reset, and the uninstall of a later managed solution gave a role the privileges of the
  Solution that the reset had removed. If you reset a state with an earlier build of 1.0.0, reset it once more.
- An import, a start and an export with many Solution roles read the role privileges once, not once for each role. With 150
  roles of 400 privileges each, a start took 23 seconds before and takes under one second now.
- An ID in the `roleIds` of a local table permission counts in any spelling, also with braces or capitals. Before, such a
  permission was closed for a contact who has the web role. It opens nothing for anyone else.
- Two Solution roles or profiles of one name with different ids are two components. Before, the later one replaced the other.
  The finding `SOLUTION_SECURITY_NAME_CONFLICT` names them: give them different names, or the same id if they are one.
- A Solution role or profile that you deleted comes back with its privileges or permissions, at the next start and with the
  next import. Before, it came back without them. If a state file still has such an empty role, delete the role and start again.
- Changed names, descriptions and display names of Solution roles, profiles and masking rules stay at the next start. Before,
  the start put the ones of the source back.
- Roles and profiles of a Solution source or of `ImportSolution` are listed in `solutioncomponents`, and
  `RemoveSolutionComponent` takes them out. A tool that counts the components of a Solution finds more rows than before.
- An emptied description, label or other text of a component that joined a Solution is exported empty. Before, the
  [export](../mirage/docs/dataverse-api.md#components-that-a-request-adds) kept the former text and an import brought it
  back. Changed descriptions of apps, forms, views and workflows are exported too.
- The privileges `prvCreateSharePointData`, `prvReadSharePointData` and `prvWriteSharePointData` exist, so a Solution role
  that names one is imported without a finding. `ReplacePrivilegesRole` keeps them and `prvReadSharePointDocument` on a
  role, as Dataverse does. Before, it removed the last one. Use `RemovePrivilegeRole` to take one out.
- A new role has [nine Global privileges](../mirage/docs/dataverse-api.md#users-roles-and-privileges), and `ImportSolution`
  puts the four for SharePoint into every role of its ZIP, as Dataverse does. Before, a new role was empty. Correct a test
  that counts the privileges of a role. Roles of a Solution source and of an earlier state stay as they are.
- Descriptions of web resources, forms, views, apps, processes, plug-in assemblies, steps and connection references are
  read from a Solution source, and the ones of web resources, forms, views, apps and processes also by `ImportSolution`.
  Before, they were empty. A description that you change stays after a restart.
- What you change on a row of a Solution source
  [stays after a restart](../mirage/docs/dataverse-api.md#components-that-a-request-adds) until the source changes that
  column. This is now one rule for web resources, forms, views, apps, processes, plug-in assemblies, types, steps, step
  images and connection references. Before, each start put the source's values back on a process, step or connection
  reference: a step or workflow that you switched off ran again. Switch it on again, or reset the state, where you relied
  on this. And a changed web resource, form, view or app never took a later change of the same column from the source.
  Now it does: make your change in the source too if you want to keep it. A source step that you move to another message,
  table or handler runs there at once; before, it ran where the source has it.
- A process of a Solution source that you delete
  [stays deleted](../mirage/docs/dataverse-api.md#components-that-a-request-adds), as a form or view does: a cloud flow no
  longer runs, and `ExportSolution` leaves the process out. Before, it came back at the next start, was still exported, and
  a flow that was switched off and then deleted ran again. Reset the state, or import a Solution with the process, to get
  it back.
- A Solution ZIP as a source brings its cloud flows, workflows, custom actions and business rules, which only its
  `customizations.xml` describes. Before, Mirage read them only from the `Workflows/*.data.xml` files of an unpacked
  Solution. An activated flow or workflow of such a ZIP now runs: switch it off, or remove it, if a test must not start it.
- Every component that a create or update writes with `MSCRM.SolutionUniqueName`, or with the `SolutionUniqueName`
  parameter over SOAP, [joins that Solution and is exported](../mirage/docs/dataverse-api.md#components-that-a-request-adds):
  also web resources, forms, views, workflows, apps, plug-in assemblies and steps, environment variables, connection
  references and custom APIs. Before, only metadata, roles and masking rules did. A name that no Solution has refuses every
  create and update with 404 `0x80040217`, also of an ordinary row: correct the header. The service of a .NET plug-in follows the parameter on `Create`, `Update` and `Upsert`; before, it ignored it.
- The `<RootComponents>` of an exported `solution.xml` are as recorded online: web resources, site maps and apps by schema
  name, plug-in assemblies by id and full name, roles and column security profiles by id. Environment variables, views,
  custom APIs, connection references and masking rules have no line. A view brings its table. An app is exported only when
  it is published: call `PublishXml` or `PublishAllXml` before the export. An import still reads the lines that an earlier
  export wrote.
- `RetrieveUnpublished` and `RetrieveUnpublishedMultiple` show a new app, and the changes of an app, view or form, before
  they are [published](../mirage/docs/dataverse-api.md#metadata-writes).
- A table that a Solution holds with all its parts is one row in `solutioncomponents`, as recorded in Dataverse. Its columns,
  views and forms have no rows, also when they are created later with the header, and the
  [export](../mirage/docs/dataverse-api.md#components-that-a-request-adds) holds all of them, not only the ones that a
  request named. Before, columns and forms had rows. A test or tool that looks for the row of a column or form must also
  accept the row of its table (`componenttype` 1, `rootcomponentbehavior` 0). Rows in a state file of an earlier
  version stay. The `Default` solution lists no columns any more.
- `solutioncomponentdefinitions` lists the component types. Numbers above 10000 differ between organizations, so read them
  from there.
- `ExportSolution` writes a web resource, a process, a site map, a connection reference and a plug-in registration that came from an import or a
  Solution source as they are now, content and names included. Before, a change made without `MSCRM.SolutionUniqueName` was
  left out, and the ZIP had the old script. Export again what you exported after such a change.
- `ExportSolution` marks the platform's own columns of a standard table, such as the name of `account`, with
  `<IsCustomField>0</IsCustomField>`. Before, `ImportSolution` refused the file with 400 `0x80044366`.
- An unmanaged `ImportSolution` also overwrites the names, collection name and description of a table that is already
  there. Before, it kept them.
- A deleted web resource, form, view, app or other component row leaves its Solutions: its `solutioncomponent` rows go
  with it. Before, they stayed.
- `ImportSolution` adds the environment variable definitions and values of the zip as rows, and they stay after a restart.
  Before, they were only kept for the next export. It also adds its connection references.
- `ImportSolution`, `ImportSolutionAsync` and `StageAndUpgrade` read `ComponentParameters`: the values of
  [environment variables and connection references](../mirage/docs/dataverse-api.md#solutions) for this import. Before,
  they were ignored. A value for an unknown variable or without `schemaname` refuses the import with the recorded error; an
  unknown connection reference and a row of another table are ignored.
- An export has the names, collection name and description that a request gave a Solution or standard table, and the
  `Length` of an added text column. Before, it had the old names, and an import of it lost `DatabaseLength`.
- `$metadata` leaves out the sales messages and the private process messages that the organization does not have.
- The site map table is a standard table: `POST sitemaps` works without a Solution source that has a site map. Before,
  it answered 404.
- Solution import and export keep more column properties and file and image limits. Several layers of one component apply
  as one, with the later layer in effect.
- CSV imports, bulk deletes, duplicate detection, `Restore`, recurring bulk delete schedules and `ExecuteWorkflow`-style
  jobs follow Dataverse more closely. A Web API action that a plug-in cannot run answers 501 before anything is written.
- Appointments made through the Web API count as busy, series carry their owner and attendees, and calendar rules handle
  night shifts and clock changes.
- Tracked reads and delta links miss no rows written between pages. Changes to Solution-defined columns are refused
  instead of failing or replacing them.
- A platform message that Mirage does not run is named once as `OPERATION_NOT_SIMULATED` in the diagnostics.
- Desktop flow outputs, retained data exports, tracking tokens, email safe descriptions, elastic reads and upserts,
  reference outputs and SOAP transaction faults answer as Dataverse does.
- A `PreOperation` step cannot give a row the file of another row.
- In the Dataverse Web API, `not children/any(...)` and `children/all(...)` on a column that column security hides from
  the caller answer the rows Dataverse answers. `not children/all(...)` leaves out rows without related rows, for every
  caller.
- In the Dataverse Web API, groups and aggregates over a hidden column, in `$apply` and FetchXML, answer 200 with the
  column read as null instead of 403 `0x8004f508`: 0 for a whole number, no property for a decimal or money column.
  A hidden column in a `link-entity` does too. A field share counts in its row in groups and aggregates, and every
  other row counts as null, instead of 403.
- **Secured lookups are hidden.** Mirage no longer joins over a lookup or customer column with `IsSecured` for a caller
  who cannot read it. The column reads as null: `$expand` gives null or an empty list, conditions on it match no row, and
  an `inner` link finds no row. Before, such a caller saw the related rows. If rows or links are missing now, look for a
  secured lookup and give the caller read permission on it in a column security profile. This also applies to SOAP, SQL,
  plug-ins, flows and portals with enhanced authorization. See
  [secured lookups](../mirage/docs/dataverse-parity.md#secured-lookup-columns).
- **Writes of a secured lookup need its update permission from every side.** This now includes
  `parent(id)/children/$ref`, `Associate`, `Disassociate`, and rows created inside one another. Before, Mirage accepted
  these from a caller without the permission. If such a write now answers 403 `0x8004f507` or 404 `0x80040217`, give the
  caller the update permission on the lookup in a column security profile. A bind through a navigation property with
  another name than its column, such as a customer column, is checked too.
- **A portal with enhanced authorization checks secured columns of related rows.** A portal Web API `POST` that creates
  related rows, or binds stored children to a new parent, now needs the column permissions of the visitor's mapped user
  on those rows. Before, only the columns of the first row were checked. If such a request now fails, give the mapped user
  or its team the permission in a column security profile.
- A `POST` to `child(id)/parent` or to a many-to-many collection leaves no new row when the link is refused. Without the
  update permission on a secured lookup, `POST child(id)/parent` now answers 404 `0x80040217`.
- **A secured column that a plug-in step adds is checked.** When a stage 10 or 20 step adds a secured column to the Target,
  the caller now needs the permission on it. Before, Mirage stored it for every caller. If a write now fails with 403
  `0x8004f507` or `0x8004f502`, give the caller the permission, or write the column with the system service. See
  [plug-ins](../mirage/docs/dataverse-plugins.md).
- **A synchronous web hook step no longer shows its unfinished write to other readers.** They see the committed rows while the
  hook is waited for, as with a plug-in assembly. When the hook itself changes the same row, the waiting write answers 409.
- **A business rule shows its error after the stage 10 steps.** A step that throws at stage 10 now wins over the rule, and the
  rule checks the values that stage 10 left. A pack function for a business rule can run twice for one write, the second time
  only for its error, so it must not keep a state between calls. See [business
  rules](../mirage/docs/dataverse-contract-modules.md#business-rules).
- A Create that a stage 10 step issues inside a `PATCH` without `If-Match` has the Upsert as its parent context, no longer the
  Update.
- **A lookup that a stage 10 step adds to a create needs Append and AppendTo.** This is about a `POST` to the Dataverse Web
  API. Before, Mirage stored the lookup for every caller. If a create now fails with 403 `0x80040220`, give the caller's
  role both privileges, or set the lookup in a stage 20 step.
- An empty `children@odata.bind` list answers 400 `0x80048d19`.
- The text of a refused write of a secured column starts with "Caller user with Id" instead of "SystemUser user with Id".
- A `POST` that sets a secured lookup to null needs no create permission on it.
- `Disassociate` empties the lookup of a one-to-many relationship also when it names another row.
- The `@odata.etag` of a row without a `versionnumber`, such as a row of a data pack, is now different after each start of
  Mirage. Before, a caller could check guesses of a hidden column against it. `If-Match` works as before. If a write
  answers 412 after a restart, read the row again. Do not store such an ETag in a test.
- Column metadata reports that custom lookups, custom customer columns and some standard lookups can be secured. A `PUT`
  of the definition of a lookup you created through the Web API answers 204 instead of 400.
- In the Dataverse Web API, some reads of a hidden column through a `link-entity` or a lookup answer the error every
  caller gets instead of 403 `0x8004f508`: `min` and `max` of text 400 `0x8004112f`, `$orderby` beside a group
  400 `0x80041134`. If your code checks for the 403, check for these codes too.
- In Dataverse Web API FetchXML, `min`, `max` and `avg` of a whole number answer 0 instead of no property when no row
  matches, as `sum` does. A count of a money column in a `link-entity` answers 400 `0x80060888`. An aggregate through a
  lookup answers 400 `0x80041103` for every caller when the table has no column of that name.
- In a Dataverse Web API collection read with `$expand=children($orderby=column)`, the related rows also carry a secured
  `$orderby` column that `$select` leaves out, for a caller who can read it.
- **Masked columns answer more queries, as Dataverse does.** Only a condition written on a masked column of a table in the
  query is refused with 400 `0x80041155`. Conditions through a lookup or `any(...)`, orders, groups, `distinct` and
  aggregates now run on the stored values and answer 200 with masked results, in the Web API, SOAP and plug-ins. Flows follow them.
  **A masked reader can therefore find a value by guessing.** Mirage reports such a filter as
  `MASKING_STORED_VALUE_TESTED`. Check your columns with a masking rule: where a value must stay secret, remove Read on
  the column. See [masked columns](../mirage/docs/dataverse-parity.md#masked-columns-in-the-dataverse-web-api).
- `count` and `countcolumn` of a masked column in FetchXML answer the text `"*"` instead of a number. Count the primary key
  instead. `UnMaskedData=true` beside `fetchXml` answers 400 `0x80060888`, and the rows of `$expand=children` stay masked in a
  collection read with `UnMaskedData=true`.
- A `RetrieveMultiple` plug-in step on a table no longer gives plug-ins and flows the stored values of its masked columns.
- When a `RetrieveMultiple` plug-in step adds a `link-entity` on another table, a plug-in that reads the rows now gets them, as
  the Web API and SOAP do. Before, it got no rows. The caller needs Read on the added table, otherwise the read answers 403.
- When a `RetrieveMultiple` plug-in step orders a query by a column that the caller reads masked, the paging cookie no longer
  shows the stored values. This applies to the Web API, SOAP, plug-ins, Liquid `fetchxml` and `/_api`. On a portal it also
  applies to a hidden column and to `@odata.nextLink`. Such a FetchXML answer has no usable paging cookie: ask for the next
  page by its number.
- SOAP and plug-in queries answer groups and aggregates over a hidden whole number or text as the Web API does, instead of 403
  `0x8004f508`.
- `ExecuteCosmosSqlQuery` refuses every query of an elastic table that has a secured column, also for a System
  Administrator: 400 `0x8009724b`. Before, only a filter or an order on a masked column was refused. Read such a table with
  `$select` and `$filter`.
- In the Dataverse Web API, aggregates that Dataverse refuses for every caller answer its errors: `min` and `max` of
  text 400 `0x8004112f`, counts of a money column 400 `0x80060888`.
- A user reaches rows that it or one of its teams owns with a role of its own of any depth. A Basic role held through a team
  with member inheritance reaches the rows of the user and of that team. The rows of the user's other teams are not recorded
  for it and stay closed: give the other team, or the user, a role too. A role with team privileges only (`isinherited` 0)
  keeps to the team's rows at
  Basic depth only.
- A Local or Deep role of a team covers the rows of the team's business unit, with any `isinherited`. A member of another
  unit no longer reads its own rows through it: give the user a role of its own.
- Giving or taking a security role needs `prvAssignRole`, besides every privilege of that role. The built-in System
  Administrator and System Customizer roles have it; add it to your own roles for users who manage roles.
- `AddPrivilegesRole` needs `prvReadSolution` and `prvWriteSolution` when the organization lists them. A refused change of
  a role's privileges names the caller, the action and the missing privileges, as Dataverse does.
- Manager hierarchy reads the platform's organization columns (`ishierarchicalsecuritymodelenabled`,
  `maxdepthforhierarchicalsecuritymodel`, `usepositionhierarchy`). A manager reaches the rows that a report owns itself. The
  documented access to rows of the reports' teams and to rows shared with them is not recorded: Mirage refuses it and says so
  once with the finding `MANAGER_HIERARCHY_OWN_ROWS_ONLY`.
- An assignment is checked for the Assign privilege, for access to the row before the change and for Read on the table
  of the new owner; the caller may lose the row by it. SOAP Assign now needs the Assign privilege and Read on the row
  too.
- `RetrievePrincipalAccess` lists CreateAccess only for a row the user reaches, and the caller needs Read on the row.
  `RetrieveUserPrivileges` leaves out team roles with team privileges only, and the four functions for named privileges
  honour `ExcludeTeamBasic`.
- Data imports, notes uploaded in blocks, `Book`, series, emails from a template and the Power Fx create permission work
  for a member who may create rows only for its team.
- `RetrieveRecordWall` and `RetrievePersonalWall` answer a `Keyword` with several wildcards at once, also for a long post.
  `*` and `%` now match across line breaks too.

#### SQL endpoint

- `UNION`, `CASE`, `COALESCE`, `ISNULL`, `DATEADD`-style functions, typed parameters, `SELECT @v = ...`, `GROUP BY` and
  large joins behave as expected.
- An open SQL connection follows a user's move to another business unit and is refused (18456) once the user is
  disabled.
- Refused statements, errors of running queries and refused logins answer as Dataverse does: 40000 with a JSON message,
  40001 and 18456. The connection stays usable.
- New: `IF`, `BEGIN ... END`, `TRY ... CATCH`, `INTERSECT`, `EXCEPT`, `OFFSET ... FETCH`, `CHECKSUM(*)`, `CHECKSUM_AGG`,
  `BINARY_CHECKSUM`, `GROUPING`, `APPROX_COUNT_DISTINCT`, `WITH ROLLUP`, `PIVOT`, `UNPIVOT`, `VALUES`, `OPENJSON`,
  `STRING_SPLIT`, `sys.tables` and `INFORMATION_SCHEMA.TABLES`. Row and column security apply to each.
- New: window functions (`ROW_NUMBER`, `PERCENT_RANK`, `CUME_DIST`, `LAG`, `LEAD`, `FIRST_VALUE`, `LAST_VALUE`) and
  aggregates with `OVER`, partitions and frames. `RANK`, `DENSE_RANK` and `NTILE` are refused, as in Dataverse.
- Aggregates with `OVER` stay fast over large tables: a frame that moves from row to row is not read again. `STDEV` and
  `VAR`, and a sum of a `float` column whose frame does not start at the first row, still read each frame.
- New: `SET` options, which hold until the end of the batch, and table, join and query hints, which are ignored.
- `EnableTDSEndpoint` in `orgdborgsettings` of the organization row switches the endpoint off and on. A `PATCH` of
  `orgdborgsettings` keeps the elements it leaves out. The text is read as XML, and CDATA is stored as plain text. A text
  with a comment is refused with 400 `0x80048514`, as in Dataverse: remove the comments. A text that is no well-formed
  `<OrgSettings>` document and a wrong value of `BypassBusinessLogicExecutionStepIdsLimit` are refused with 400 too.
  Nothing is stored then.
- `SET LANGUAGE` takes nine languages, and `@@LANGUAGE` answers the language's own name, such as `Français`.
- The columns that only SQL has hold the values of Dataverse: `<lookup>dsc` is 0, and `crm_moneyformatstring` and
  `crm_priceformatstring` give the format of the row's currency.
- `SELECT *` answers for nearly every standard table, such as `account`, `contact` and `systemuser`. It was refused with
  "Could not find a property named ..." because of a column that no read returns.

#### Plug-ins

- A refused call that a plug-in catches no longer mixes up the rows of its transaction: a later delete in the same request
  could remove a neighbouring row.
- A CLR plug-in can [call back into Mirage](../mirage/docs/dataverse-plugins.md#service-callbacks-during-clr-execution) to
  get a token, read committed rows and commit a batch. Successful writes of an asynchronous step survive a later
  exception; synchronous steps roll back with the parent write.
- Activated custom process actions can be called from the Web API, flows, SOAP and the SDK. When a step cannot be
  interpreted, none runs and `CUSTOM_PROCESS_ACTION_STEPS_SKIPPED` names the reason.
- Generated table classes work, and plug-ins read `FormattedValues` and date groupings as the Web API answers them.
- A trusted handler can store, read and clear File and Image columns, and rule `secondary` actions accept `uploadFile` and
  `deleteFile`. `readSolutionPluginAssemblies(roots)` lists registered assemblies.
- `pluginAssemblySources` takes folders of several repositories with `exclude` and `compare: content`. Stale-build
  warnings name only affected assemblies, `PLUGIN_ASSEMBLY_BUILD_UNCERTAIN` marks cases only a build can decide, and a
  missing build is reported.
- `${origin}` in `pluginOutbound.rewrites[].to` and `environmentVariables` names the runtime itself.
- [`webhookOrigins`](../mirage/docs/dataverse-plugins.md#webhookorigins) lists the exact origins that registered web hooks
  may call besides loopback, such as a service in another container.
- Saved background work runs after the next start is complete, and changed assemblies are accepted while old steps run.
- A read with a writing step keeps rows that other requests commit. A start removes CLR folders of ended runtimes;
  `PLUGIN_CLR_FOLDERS_KEPT` names those
  [still possibly in use](../mirage/docs/dataverse-plugins.md#uploaded-assemblies-run-by-default).
- A project or NuGet folder may be reached through a link or have a comma, a semicolon or an equals sign in its name. A
  `Microsoft.Xrm.Sdk` that is too old for the plug-in host is reported with the version to restore.
- When the plug-in host or its compiler does not start, for example because a policy blocks it, the error says so, and
  `PLUGIN_CLR_HOST_REFUSED` or `PLUGIN_CLR_LOAD_FAILED` records the path.
- While one plug-in step is debugged, other steps of the same assembly no longer end its host after two minutes.
- A Web API call of a custom API that sends an `EntityCollection` parameter without rows now answers 400 `0x80040216`, as
  recorded online. Leave the parameter out instead.
- An upsert of an elastic table now runs the steps on Upsert and UpsertMultiple, with their recorded order and outputs,
  and no step on Create or Update. For a standard table such a step never runs: the warning
  `PLUGIN_STEP_UPSERT_NOT_RUN` names an exported one without a table
  ([steps on Upsert](../mirage/docs/dataverse-plugins.md#steps-on-upsert)). Register it on Create and Update. An
  `UpsertRequest` that a plug-in sends for an elastic row runs these steps too.
- `CreateMultiple`, `UpdateMultiple`, `DeleteMultiple` and `UpsertMultiple` of an elastic table run the bulk step once and
  the step of the single message for each row, stage by stage, as recorded. A step that fails before the rows are written
  now leaves all of them unwritten, and one that fails afterwards leaves all of them in place. Before, each row stood on
  its own, and a step on `DeleteMultiple` was refused with 501
  ([bulk messages of an elastic table](../mirage/docs/dataverse-plugins.md#bulk-messages-of-an-elastic-table)).
- A plug-in now reads the `EntityName` of an `EntityCollection` parameter that a SOAP request sends to a custom API, also
  of an empty one. An empty collection without a name is refused with `0x80040203`, as recorded online.
- A change of `isolationmode` of a plug-in assembly to 1, 3 or `null` answers with the errors recorded online.
- 71 more platform messages, such as Send, SetParent, PickFromQueue and the Replicate messages, have the `sdkmessageid`
  and flags of Dataverse, and every platform message has its `categoryname`. An exported step that names such a message
  by its id only is now recognized. Saved steps move to the new ids at the next start.
- A plug-in now gets the file `<assembly name>.dll` of its package in any version, as recorded online. A file that is older
  than the reference was refused before. A dependency that is not found fails with the text of the Dataverse sandbox,
  which a plug-in that catches the exception now reads on macOS and Linux too
  ([versions](../mirage/docs/dataverse-plugins.md#uploaded-assemblies-run-by-default)).
- A custom API from Solution files now runs the plug-in type that `<plugintypeid>` names as its main operation, by
  `plugintypeexportkey` (the id of the type) or by id; an id wins over a key. A custom API that names a plug-in type no
  selected Solution holds is reported as `CUSTOM_API_PLUGIN_TYPE_UNKNOWN` in `inspect`, the bootstrap report and the
  runtime's diagnostics.
- `plugintypes.plugintypeexportkey` now equals the id of the type and ignores a value sent on create or update. A type in a
  plug-in package has a key of 64 hexadecimal digits instead, as online; its value is
  [Mirage's own](../mirage/docs/dataverse-plugins.md#custom-apis-and-dataverse-functions).
- A synchronous step on Create may set `ownerid`: the owner is checked after PreValidation and after PreOperation, and
  the owning user, team and business unit follow it.
- In `dry-run` and `simulation`, a write whose synchronous plug-in step calls a service that writes meanwhile (Web API,
  local Blob, Queue, Table or Service Bus) is saved again instead of failing with 403 "Schema changes require deep
  simulation"; in `deep` it no longer fails with 409 without a `schemaPath`, and no longer writes an unchanged schema to
  the pack DATA file with one. Such a write no longer changes the global metadata version that the Web API reports.
- A failing step of a background workflow now undoes what it wrote itself; what the steps before it wrote stays. Traces
  and the console show the run of a failed, refused or canceled background workflow job as an error or as canceled.
- The job of a succeeded background workflow with "Automatically delete completed workflow jobs" is removed with its
  logs; failed, canceled and waiting jobs stay.
- A waiting background workflow job continues with the steps its run started with when the workflow is edited,
  deactivated, deleted or made real-time meanwhile; new runs use the edited steps. Jobs that an earlier version left
  waiting continue in the current definition and are canceled when it was deleted.
- Background workflow jobs now have `depth`, `correlationid` and `retrycount`; one CorrelationId goes through jobs,
  child workflows and nested steps, and `MessageName` in custom activities is the message that started the run.
- `ExecuteWorkflow` of a real-time workflow now answers 204 without a body instead of 200 with an empty id.
- A workflow that `ExecuteWorkflow` starts now runs as the user who starts it: a real-time one also with run-as owner, and
  a background one that an application starts for another user as that user. Before, these wrote as the workflow owner and
  as the application. Give the starting user the privileges that the steps need.
- Canceling a waiting workflow job by hand sets its `friendlymessage`, and the `workflowlog` rows of a wait now show
  running (1), waiting (5) and canceled (4).
- The answer of a plug-in step that throws is as online: `TraceText` also for an ordinary exception, for a fault that the
  plug-in lets out and in SOAP, SOAP with the `ErrorDetails`, several trace lines each on a line of their own, and the
  type that threw when the step is nested in a custom API. The plug-in trace log names the `OrganizationServiceFault` for each
  of them. See [Pipeline](../mirage/docs/dataverse-plugins.md#pipeline).

#### Flows and connectors

- Flows run the documented expression functions for text, collections, numbers, dates, time, URIs, base64, forms, XML and
  XPath, and `actionBody()` and `actionOutputs()`. `action()`, `appsetting()` and `listCallbackUrl()` in the inputs of an action fail
  that action, not the flow, with the warning `FLOW_FUNCTION_UNKNOWN`. Date and number functions take a locale, and large and decimal
  numbers keep their digits.
- Http actions send Basic and Raw authentication (others warn `HTTP_AUTHENTICATION_NOT_SENT`), read form and multipart
  answers and pass files. A Response keeps text, files and its content type.
- HTTP triggers keep the caller waiting for a Response after a wait, read their authentication settings, and the local
  authority issues tokens for the flow service.
- Waits, loops, approvals, child flows and restarts behave correctly; an interrupted run ends `FlowRunInterrupted`. A
  run that a row or a performed action starts is listed as `Running` while it runs and can be cancelled; if the runtime
  stops meanwhile, it ends `Failed` (`FlowRunInterrupted`) and is not run again.
- Others see the row of a Dataverse action at once, the run sees what others change meanwhile, and the last write to a
  column stays. A service that a cloud flow calls can read and change the organization's rows before it answers, also
  the row that the run just created; until now its write waited until the flow run ended.
- Other requests no longer wait while a flow run waits for a service, a pack handler, a script or a retry; a reset or a
  preset does not wait either, and ends the run.
- A run that a failed action failed has `ActionFailed` "An action failed. No dependent actions succeeded." in its run
  record, as online; the answer and the diagnostics still name the action with `LocalFlowFailed`. A Dataverse action on
  a missing row now also answers status 404 and the error code `0x80040217` in its outputs.
- A child run no longer stays `Running` when its parent fails, and `CancelAllCloudFlowRuns` also ends a child run that
  waits for a service. A file action or a Dataverse action in a flow no longer stops the run for good, and an OAuth
  token that a flow run refreshed stays when the run fails.
- A page that calls a cloud flow gets nothing for a Response without a body, where it got `{}`. The statuses 205, 403, 501,
  504, 505 and 599 of a Response answer the page with the codes of the hosted site.
- Child flows with an HTTP Request trigger run, and a child's answer names its content type, also from "Respond to a Power
  App or flow". An answer without a body has no `body` in the outputs of the parent. A trigger that names its callers does
  not refuse a parent flow. A child that ends without its Response answers the parent 502 `NoResponse`, and a flow cannot
  be turned on while its child has no Response action. An HTTP Request trigger accepts secured
  outputs, `result()` reads Apply to each and Do until loops, and an `Http` action keeps the header spelling of the server.
- An unknown function fails only the action that calls it, also in a condition or a loop, and the warning `FLOW_FUNCTION_UNKNOWN` names it.
- Conditions take one or more operands and compare with `null`. Teams and mail actions that only send are recorded in
  the outbox without a pack. Preflight lists the grants each flow needs, and `flowIdentities` can run a flow as a local user.
- `RunDesktopFlow` works with a pack handler.
- `analyze` hints at a flow input that starts with an escaped expression (`FLOW-EXPR-003`).
- A flow or plug-in that calls a custom API with a pack handler but no definition is told so.

#### Azure services

- [Azure SDK endpoints](../mirage/docs/azure-sdk-endpoints.md) (`providers.azureEndpoints: true`) serve unmodified Blob,
  Queue, Table and Service Bus clients from the same data as flows, web hooks and the message bus, without Docker or an
  emulator. Companions receive the connection strings, with keys masked in output.
- The local message bus declares queues, topics and subscriptions, and supports sessions, subscription rules, deferral,
  dead-lettering, duplicate detection, lock renewal, scheduling and time to live.
- The `@azure/service-bus` and `@azure/data-tables` clients for Node.js work against the local endpoints, and an oversized
  message is refused at once.
- **Reset** removes blobs of the local Blob endpoint also while the endpoints are off, for example after a start with
  another startup profile.
- `paqvilo mirage functions-host` runs a built [Azure Functions](../mirage/docs/azure-functions.md) .NET isolated-worker
  project with HTTP, timer and Service Bus triggers and bindings.
- `mirage functions-host` shows what `Program.cs` writes to the console while it starts, once the start of the worker
  succeeds. It stops on `SIGTERM` or Ctrl+C, and reports a failed start or an ended worker, also while a process started
  by a function still runs.
- The flow Service Bus connector reads exported `message/...` parameters and session IDs, and sends files as bytes.
- A service that a synchronous plug-in step waits for can write to the Blob, Queue and Table endpoints and send to the
  Service Bus. These writes commit at once and stay when the step fails.
- Blob downloads and uploads, tag searches, queue polling and Arc managed identity are more reliable.

#### Model-driven and canvas apps

- Canvas galleries keep input and selection with their rows and read row controls. Dates, named formulas, writes and
  connector refreshes behave better, and a gallery inside a gallery is reported as not hosted.
- Power Fx collections, `Patch`, `Remove`, `Sort`, `LookUp` and `Text` behave more like the platform.
- Model-driven forms, grids and views keep dates in every time zone, do not block a save on hidden required columns, and
  keep the order of linked columns.
- Recent and pinned items, and the columns, widths and filters of a view, no longer replace what another open tab saved.

#### Administration

- Move what Mirage takes as now, freeze it, or let time pass so that due flows and jobs run: `mirage time`, the page
  **Runtime > Time**, `simulator.time` and the setting `time`. The same command moves the dates of records, so that old data
  looks recent, overdue or spread over a window, and undoes it exactly
  ([guide with recipes](../mirage/docs/time.md)). Without a setting or a command nothing changes.
- Test how an app handles a slow or failing Dataverse: `dataverse.faults` delays Web API requests or answers them with a
  503, a 500, no answer or a closed connection, by table, operation (bulk messages and `$batch` included), method or
  path, for every request or a share of them
  ([failures on request](../mirage/docs/dataverse-api.md#failures-on-request)).
- `PATCH /_sim/api/dataverse/environment` and the Environment settings change all three service protection limits while
  Mirage runs: `executionMsPer300s` and `concurrentRequests` as well as `requestsPer300s`.
- A warning that a page or a grid repeats on every request, such as `PERMISSION_JOIN_WITHOUT_READ`, no longer pushes the
  other findings out of the list of 300. Findings about reads without a table permission now say what to do.
- A reset or a preset keeps the security roles, record filters and user mappings that enhanced authorization derived.
  Before, a mapped user read no rows, or got 403, through the Web API afterwards.
- The 409 `StateConflict` of a preset, an import or an enrichment plan names the tables that changed meanwhile.
- When a start moves file and note bytes to a storage provider, they leave the state file at once. In a journaled state
  they stayed until its next rewrite.
- The first write after a reload of site content also saves the reloaded rows in a journaled state. Before, each
  restart gave them new row versions.
- Pinned and recent personas of open tabs no longer replace each other, in the administration and on the sign-in pages.
- Follow a request in [Activity](../mirage/docs/tracing.md) and check the steps behind a permission decision.
- In a Power Pages preview, **Tweaks → Data presets** finds and reviews a preset. **Apply now** replaces its sections for
  everyone using that runtime. Check [where edits are saved](../mirage/docs/sim-administration.md#data-presets) first.
- [Switch several rules](../mirage/docs/sim-administration.md#switch-declarative-rules-together) or
  [several operations](../mirage/docs/operations.md#change-several-operations-at-once) in one request, with undo.
  `PATCH /_sim/api/environment/variables` changes several overrides at once.
- `mirage operations list` shows the effective modes of a running runtime, and `mirage operations set`
  [changes them](../mirage/docs/operations.md#from-the-command-line).
- `GET /_sim/api/openapi.json` describes every administration route. Wrong methods answer 405, missing records 404 and
  large bodies 413. Every diagnostic has a severity.
- Record lists sort the complete list too, and a state import without a `dataverse` or other section keeps the
  administration working.
- `POST /_sim/api/state/import` now also refuses `datasetPermissions` or `provenance` that is not an object with 400
  `InvalidRequest` (before: 500 or accepted).
- `PUT /_sim/api/environment/profiles` now answers 400 `InvalidRequest` for a body that is neither a JSON object nor
  `null`, also on a host that cannot switch profiles.
- The administration keeps large numbers exact, edits and deletes entries reliably, searches text with quotes and
  backslashes, and no longer fails or loses changes under concurrent jobs or slow requests.
- Traces, exports, the audit and logs mask more credentials, and a malformed local sign-in request or token answer no
  longer ends the runtime.

#### Testing and public API

- `createSimulator`, `createMirageContext` and `preflight` start
  [a configured site or project](public-api.md#start-a-configured-site-or-project), with `profile` for a startup profile.
  `loadProjectConfig(file)` returns a resolved project file.
- A `signal` [cancels a start](public-api.md#cancel-a-start) with an `AbortError`. A cancelled or failed start closes what
  it opened and leaves the state files as they were.
- Every public entry point ships TypeScript declarations. Include `DOM` in `lib` or load `@types/node` for web globals.
  The Code Apps entry points also need types from `vite` and `@microsoft/power-apps`.
  The [guide](public-api.md#the-simulator-object) lists every member of the
  simulator object.
- `connectRuntime` reads and changes operations and plug-in rules, and `runtime.logs({ before })` reads earlier lines.
- `simulator.time` and `connectRuntime().time` set, freeze and advance the server time and move the dates of records
  ([server time](../mirage/docs/time.md#from-a-test)). A `clock` that you pass to `createSimulator` still wins.
- `store.upsert` accepts a key text such as `x_code='K1'`: it updates the row that holds the alternate key, or creates
  one with the key columns and a new primary key, instead of a row whose ID is the key text. With `ifMatch` it no longer
  creates a missing row of an elastic table; it answers 404.
- Importing a state whose tables or columns are only listed in another order is no longer refused as a schema change in
  `dry-run` and `simulation`.
- `observeContext`, `assertLocalRuntime`, `assertReportOutput` and `runBoundedStage` help your own acceptance runners.
  `allowQuickViewReloads` accepts quick views that reload, and a crashed page ends the run. From 1.0.1 on, the
  option is removed and refused: such a quick view passes by default.
- Test sessions handle large cookies, downloads and non-JSON answers, and overrides of settings and snippets work in any
  letter case.

#### Data packs, profiles, state and storage

- Packs can say which date their data was written for (`time.asOf`), so that demo data stays fresh, and write dates such as
  `{ $time: '-1h' }` ([dates that stay fresh](../mirage/docs/data-packs.md#dates-that-stay-fresh)). Rows without a creation
  date get the server time.
- [Startup profiles](../mirage/docs/data-packs.md#startup-profiles) apply each dataset once across portals, can build on
  another with `extends`, and accept plug-in rules. Catalogue files accept YAML merge keys.
- A startup profile accepts `providers`. It merges over the site's `providers`, so one team can open the Azure SDK
  endpoints or declare queues. `azureEndpoints: true` opens the endpoints with the settings of the site, and `false`
  closes them for one profile.
- The `operations` setting and packs give flows, plug-in steps and server logic
  [default modes](../mirage/docs/operations.md#default-modes); `operationGroups` names sets of them. Wrong keys, modes and
  personas are refused with close matches.
- A kept state follows the rules of the loaded pack, and changed datasets are reported.
  `--refresh-dataset <id>` [replaces one dataset](../mirage/docs/data-packs.md#changed-packs-and-kept-state), and
  `--refresh-rules` replaces edited rules. `mirage preflight` compares a saved state with the loaded packs.
- Dataset errors have stable `DATASET_…` codes. Dataset functions receive the portal, metadata and a `records` writer for
  [paged record storage](../mirage/docs/state-storage.md#paged-record-storage).
- `personaGroups` filters only the persona lists, and **Show all groups** lists the rest.
- A persona that a catalogue declares without an active contact row is refused with the catalogue and the contact ID,
  not as unknown. Add or activate the contact with a preset or a dataset.
- `copyState(from, to)`, `createSimulator({ seedState, stateFile })` and `stateFileHolder(file)` copy states and tell
  which Mirage holds one.
- Portal profiles and [standalone projects](../mirage/docs/standalone-organization.md#companion-services) can start
  trusted [companions](../mirage/docs/data-packs.md#companion-services) with a local managed identity, a masked log file,
  a standard input that closes with the runtime and an [outbound guard](../mirage/docs/data-packs.md#outbound-guard).
  Their settings accept `${dataverseOrigin}`, the address of the running Dataverse API. A placeholder without a value
  fails the start and names the setting and what to switch on. Logs keep ports, dates, short values and common words
  readable; name a secret so that its name says so.
- Companion logs, captured error output, Code App dev server output and the Functions host mask values under password
  names with `pw`, `psw`, `pswd` or `passwd` in any case and joined form, such as `SMTP_PW`, `smtpPw` and `DBPSW`. `0`,
  `yes` and `no` are no longer masked in process output, like `true` and `false` before.
- `plainEnv` of a companion service lists names of `env` and `passEnv` whose values stay readable in its log and error
  output; a listed name that looks like a secret is reported as `COMPANION_PLAIN_SECRET`.
- Start errors of a companion service call it a companion service, name `companionServices[].timeoutMs` and say where
  its output is. `COMPANION_SERVICE_EXITED` names the service, its exit code or signal and its log file.
- Background jobs, restarts and uploads append to the
  [state journal](../mirage/docs/state-storage.md#how-the-journal-stays-small) instead of rewriting the state file.
  `persistence.compactionIdleMs` sets when it is compacted.
- Reset works on large states, keeps users written during it, and ends shared links. Paged tables work with plug-ins,
  flows, rules, classic workflows, imports and queues.
- State exports carry file, image and note content. Large states with unusual characters open again, and failed saves or a
  full disk keep the previous files.
- Older states are repaired or completed at start where possible, and a warning names local table permissions that differ
  from the export.
- `dry-run`, `simulation` and `deep` levels run multistep forms, sign-in, invitations, web roles, reset and shared
  organizations without extra mappings.
- A source reload, a changed environment variable and a preset keep what the platform adds to its own tables, for example
  the primary name and columns of `sharepointdocument`, and a companion with `environmentVariables` starts in `dry-run`.
  A table keeps the managed flag of an imported solution, and an alternate key with repeated values stays `Failed`.
- A Solution may name platform tables such as `asyncoperation`, `solution` or `managedidentity` in its relationships;
  such a start failed before. A platform table that the Solutions no longer define gets the platform's definition back.
- A Solution may export site tables such as `adx_webrole` or `mspp_webpage`. Their labels stay after a reload, a changed
  environment variable is accepted in `dry-run`, and columns follow a changed export or Solution. A data pack can add
  columns to such a table. A kept state that lost the labels gets them back at the next start.
- What the metadata API adds to a Solution or standard table stays after a reload, a changed environment variable, a
  preset, a state import and a restart: `CreatedOn`, `ModifiedOn` and `IntroducedVersion` of a column, the default of a
  Yes/No column, a translated table label, a deactivated alternate key, and the relationships to a table that the API
  created. A reset keeps the column facts, labels and keys too. Facts that an earlier version already lost do not come
  back: change the column or create the relationship again.
- The definition of a Solution or standard table shows a label from a translation file in place of the label of the same
  language that the Solution or the platform gives. Before, only the export of translations had it.
- An N:N relationship made through the metadata API gets the `sdkmessagefilter` rows of its intersect table at once, and
  they go when it is deleted. Before, a reload was needed for both.
- The definition of a column that the metadata API adds to a standard table such as `account` shows its `CreatedOn`,
  `ModifiedOn` and `IntroducedVersion`, and `IsValidForForm` and `IsValidForGrid` are `true`, as on a custom table.
- A column that a Solution or the metadata API adds to a standard table such as `contact` has a `ColumnNumber` from
  10001 up. It keeps the number after a reload and a restart, and no other column gets it later. The state file of a
  project with such columns is written once more after the update.
- The recorded platform columns of `account` and `contact` show their number, 1900-01-01 as `CreatedOn` and
  `ModifiedOn`, and version 5.0.0.0. The [reload rules](../mirage/docs/bootstrap-and-sources.md) list them.
- A column or table that the metadata API makes has the version of the solution in `MSCRM.SolutionUniqueName` as its
  `IntroducedVersion`, and 1.0 without the header. A changed `MaxLength` changes the `DatabaseLength` as well.
- A `PUT` of a standard table, or of a table that a Solution defines, changes its labels. Before, it was refused. Without
  `MSCRM.MergeLabels: true` a language that you leave out shows its original label again. A display name without a label
  in the base language replaces the base language label too. A language that is not provisioned is ignored. Other
  changes to such a table are still refused.
- `IsManaged` of a standard table and of its labels is `true`. Check a client that tells your own tables from the
  platform's by it.
- The rows of a portal list or subgrid, the notes of a record and the data set of a code component describe a column with
  the same number, dates, version and form and grid flags as its definition. So do the SDK messages `RetrieveEntity`,
  `RetrieveAllEntities` and `RetrieveAttribute`.
- The definition of a table shows the `Description` that its Solution or a translation file gives, and so does the
  definition of a file or image column of a Solution.
- A lookup that was changed twice through the metadata API goes for good when its column or relationship is deleted.
  Before, a reload brought the column back, and the relationship could not be made again. Delete a column that came back.
- Deleting a customer column, or a lookup to more than one table, deletes all its relationships. Before, only the first
  one went and the column stayed.
- A preset that maps a table which the Solutions only name in a relationship keeps its own entity set, name column and
  columns, also when a Solution no longer names the table. Before, a guessed entity set replaced the declared one. A
  saved preset that already holds the guess keeps it: save the preset again with the right entity set.
- A reload of unchanged sources does not write the state file.
- A preset can declare a `version`; `PRESET_DRIFT` and `PRESET_VERSION_UNAVAILABLE` report a kept state that differs.
- A kept state gains the tables that the sources name since. A file that is no state is refused with `StateFileInvalid`, and
  a state of a newer release with `StateVersion`.
- An uploaded or deleted file whose storage index cannot be saved no longer appears as stored or deleted until the next
  restart. Saving a state file below 16 MiB needs about an eighth of the disk writes.
- `package.json`, project files, exported flows, environment variable values and local data files may start with a byte
  order mark. A file saved as UTF-16 is refused by its name; in a Solution ZIP, Mirage names it and uses the rest.
- A state file may lie in a folder with sources. A journal that cannot be compacted is reported as
  `STATE_COMPACTION_FAILED`.
- A runtime that stops saves the writes still in its queue. When one waits longer than 5 seconds for something else, the
  runtime stops without it and reports `STATE_WRITES_UNFINISHED`.
- The system job that moves a user's rows to a new business unit continues after a restart that interrupted it.

#### Checks and reports

- `--summary` on `analyze`, `lense doctor`, `lense audit`, `lense list`, `mirage preflight`, `bootstrap-report` and
  `liquid-inventory` prints the verdict, counts and errors. `--min-severity` on `analyze` and `lense doctor` hides lower
  findings.
- `mirage preflight` reports a missing .NET SDK, stale or missing plug-in builds and an unset application secret, and
  accepts a project without Solutions. Reports name each plug-in step that does not run, with the reason.
- `mirage bootstrap-report` and `lense doctor` each print the same report on every run over the same sources.
- `mirage bootstrap-report` accepts API and model-driven projects, lists plug-in assemblies and steps and sizes the local
  tables.
- `mirage inspect` warns `PORTAL_FETCHXML_TOP_IGNORED`, with file and line, for FetchXML `top` in a portal's Liquid
  sources, scripts and server logic: the portal never applies it, so use `count`, or OData `$top` on `/_api`. It warns
  `PORTAL_FETCHXML_CHECK_INCOMPLETE` when the site's analysis budget left sources out of that check.
- `mirage inspect` and `analyze` read a web file whose name has no extension by the type in its metadata. They skipped such
  scripts without a word, so a report can show more findings. Text without any type is named as not read.
- `mirage render-sweep` takes
  [expected cases and a baseline of known failures](../mirage/docs/liquid-parity.md#render-sweep-cases-and-baseline), and
  `--published-only`. One baseline entry can cover several pages, and `renderSweep` from `paqvilo/mirage/acceptance` runs
  the sweep from a program.
- `mirage.observed`, `mirage.platform` and `mirage.connections` no longer need an `evidence` text. The text has no
  effect: a file that still has it loads, and one information diagnostic, `CONFIG_EVIDENCE_UNUSED`, names the places.
  Delete the texts, or keep them as YAML comments. The text report of `lense doctor`, the runtime's status and
  `/_sim/api/platform-settings` no longer show the text.
- An observed value that changes nothing is reported, and so is a value that states the default of an earlier version
  (`OBSERVED_VALUE_FORMER_DEFAULT`), once.
- **Changed default:** a static analysis reads up to 50,000 files and 50,000 directories, where it stopped at 10,000. The
  limits of size stay. You can delete a higher `analysis.limits` that is no longer needed; a lower one still applies.
- A refused list workflow names the workflow and the criterion that the row does not meet
  (`EXECUTE_WORKFLOW_HOSTED_ACCESS`). `LOCAL_ACCOUNT_CONFIRMATION_HOSTED_REUSE` now appears when a used confirmation link is
  opened again, not when it is used first.
- A Web API create that is refused because the row has no contact says so in `TABLE_PERMISSION_DENIED`, with the column to
  bind.
- Text reports drop control characters, and baseline, environment variable and configuration errors say what to do.

#### Speed and memory

- Page rendering does not slow down with more records or pages. Large Web API, FetchXML, `$apply` and SQL reads, writes,
  flow runs and deletes are much faster and copy far less of the state.
- A write to a state of 1 MiB or more is appended to the state file, which was rewritten whole below 16 MiB. Creating
  single rows through the Web API is several times faster, and an answered write is on the disk as before.
- Restarts and reloads reuse parsed sources, state files stay small, and server logic keeps its memory when Node.js
  preloads modules. Resets, transactions and wide tables use much less time and memory; the
  [heap rule](../mirage/docs/runtime-performance.md#table-sizes-and-heap) gives measured values.
- A flow run that waits no longer keeps an old version of the tables in memory. Before, every job that started a waiting
  run added up to the size of the tables it changed until the run ended, and a large project needed a restart or ran out
  of memory at a reset. Plug-in hosts, timers and the row counts of the administration keep no old version either. If you
  raised `mirage.nodeHeapMb` for this reason, you can go back to the value of the heap rule.
- Record reads of the Dataverse Web API take about half the processor time when several users read large tables at the same
  time. Repeated reads can be faster still with the new setting `dataverse.readCache`
  ([repeated reads](../mirage/docs/dataverse-api.md#repeated-reads)). It is off by default.
- Record reads of the Dataverse Web API can run on more than one thread with the new setting `dataverse.readWorkers`, the
  number of worker threads
  ([reads on more than one thread](../mirage/docs/dataverse-api.md#reads-on-more-than-one-thread)). Writes then wait less for
  the reads of others. Each worker holds a copy of the organization in memory. The default is `0`.
- A transaction with many writes from a plug-in keeps one copy of a large table, not one for each write.
- Text that a data pack joins in code, for example with template strings, no longer takes several times its size for as
  long as the state lives. The runtime keeps the plain text of the rows that a preset or a dataset returns. A pack needs
  no change; the [guide](../mirage/docs/runtime-performance.md#table-sizes-and-heap) says what a large preset needs while
  it is built.
- A start no longer counts the rows each visitor can read. The counts are made when the administration state is read, so
  a large project starts faster. `status.permissionModel.visibleCounts` of `simulator.state()` holds the counts of the
  moment you first read it: read it before you change data that you compare with.
- On macOS, `mirage stop`, Ctrl+C and `simulator.close()` end as fast with source folders that are symbolic links as with
  ordinary ones; a large project took half a minute. The same holds for the source watchers of Lense. You need not
  change anything. Changes are reported with the paths you configured.
- Lense notices within a second that a source folder was replaced, or that a linked one leads to another folder. Before,
  it kept showing the earlier folder until a restart.
- A saved source file whose notice the system lost is now also found when a busy system refuses for a moment to read it or
  its folder. Before, Lense and Mirage could keep showing the earlier file until its next save.
- A configured source file can be a link that you point at another file: Lense, and Mirage on macOS and Linux, notice it
  within a second and follow that file. Before, they kept the earlier file until a restart.
- Lense and Mirage keep running when a source folder is replaced by a file, when a link leads to itself, and when a
  folder or the target of a link refuses to be read. Before, such a change could end the process. Files that only cannot
  be read are no longer reported as removed.
- With a full temporary folder Lense says that it cannot read the Git baseline. Before, it showed a committed file as new.
- Ctrl+C while Lense or Mirage waits for another program no longer leaves the output of that program in the temporary
  folder.
- On macOS, a source file that is a symbolic link is still followed after its target was deleted and created again more
  than once. Before, later edits were not noticed until a restart.
- On macOS, a link inside a source that you point elsewhere is followed also when the system lost the notice of it.
  Before, the new target and its later edits could stay unnoticed until a restart.

#### Windows

- Plug-in packages whose assemblies reference older versions of each other or of the Dataverse SDK load without binding
  redirects. Plug-ins run from longer project paths, and a path that is too long is reported with its length.
- Ctrl+Break and closing the terminal window stop `mirage serve` and `mirage dev` with their companion services. Windows
  ends a closed window after about five seconds, so use Ctrl+C for work that needs longer.
- `mirage status`, `mirage stop` and the setup page no longer show an ended runtime as running when another program has
  its process ID, and a state lock left by a killed runtime is taken over.
- A port that Windows refuses is reported with both causes: another program holds it exclusively, or Windows reserved it.
- A folder pasted from **Copy as path** works in the setup page. A path in double quotes in `.env` keeps a part that starts
  with `n`.
- Generated VS Code tasks also run where PowerShell does not allow scripts. Run `npm run editor:refresh` to update an
  existing project.
- Projects opened through a junction, a substituted drive or a share are recognised as the same project by `lense list` and
  the offline data tools.
- A catalogue path in another letter case, such as `d:\` for `D:\`, finds the running Mirage and its saved state again,
  also with a source profile. If you already have two state folders for this reason, both stay.
- Setup lists junctions and links to folders, and previews an export on a share such as `\\localhost\D$`. A source or
  project folder with a path of 259 characters or more is refused with this reason; Windows starts no program there.
- A record write waits for about two seconds while a virus scanner, a backup, a sync client or an editor has the state file
  open. If the file is still open then, the request fails and `/_sim/api/diagnostics` names the file.
- Companion services that run `dotnet run`, PowerShell or Python get the program folders and system names they need, and
  `env` and `passEnv` accept any spelling. Services, Code App dev servers and `preStart` commands started through npm or
  another `.cmd` file end when their Mirage process is killed.
- Proxy variables of the shell no longer let an Azure SDK client inside a plug-in send requests past the loopback-only
  check.
- Starting with HTTPS no longer runs PowerShell each time when the account name has letters such as Ł or Cyrillic, and the
  key file is made private also when PowerShell cannot change permissions.

#### Packaging

- A Docker container runs `mirage start --help` and exits at once, and managed identity works in project paths with
  non-ASCII characters.

#### Contributors

- [Local checks](../CONTRIBUTING.md#local-validation) can compare a topic against its release branch, and validation
  explains how to fetch missing history.

## Earlier releases

The [notes for 0.9.4 through 0.9.9](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md) are preserved
with the code they describe. Use the installation requirements above when moving to 1.0.0.

## 0.9.9

[Changes and migration guidance](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md#099)
cover macOS, Docker, Power Pages compatibility and Dataverse interoperability. Check cached header and footer
expressions if they depend on the current request.

## 0.9.8

[Tracing, debugging and analysis](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md#098)
introduced summary tracing and changed source fingerprints. Recapture stale network baselines before comparing results.

## 0.9.7

[Inspect and X-ray](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md#097)
distinguish source matches from evidence of execution.

## 0.9.6

[Dataverse, model-driven and canvas apps](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md#096)
expanded local Solution support. Review which project scripts you trust before enabling model-driven extensions.

## 0.9.5

[Demo, panel and setup changes](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md#095)
include the switch to Ctrl for interacting with a page while X-ray is active.

## 0.9.4

[Project and testing changes](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md#094)
cover project configuration, local rendering and larger datasets.
