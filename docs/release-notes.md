# Release notes

## 1.0.0

Changes since 0.9.9. Read [Upgrading](#upgrading) before you change the version: several changes need an action.

### Upgrading

Use Node.js 26.13.1 or a newer 26.x release. An existing `^0.9.x` dependency will stay on that line until you
change the range. From the folder containing your project's `package.json`, run the following commands after the
1.0.0 package is published.

```sh
npm install --save-dev paqvilo@^1.0.0
npx --no-install paqvilo doctor --setup --browser msedge
```

Use `--browser chrome` for Chrome. Commit the manifest and lockfile together. Check the intended export, environment
and profile in [Setup](setup.md) before starting a preview. If you use [Docker](docker.md), update any image tag
pinned to the old version. For a prerelease build, follow [branch packages](branch-packages.md).

Keep a copy of a state file that you may open with an earlier release again. State files of earlier releases open as
they are. A journaled file (16 MiB or larger) is rewritten in a new format after its first write, and earlier releases
refuse that format with `StateVersion`.

Then check the lists below for what your project uses.

#### Sources and data

- A Solution folder or ZIP that does not exist, cannot be read or is corrupt stops the start. Correct the path or remove
  it from `solutionRoots`. A readable one without a Solution starts with the warning `SOLUTION_ROOT_EMPTY`. `importSolutionData()` rejects with
  [the same code](../mirage/docs/bootstrap-and-sources.md); pass `{ allowUnreadableRoots: true }` to import the other
  roots.
- A Secret environment variable with a plain default, value or override now stops the start, also with a state that
  started before. `UpsertEnvironmentVariable` refuses it too. Use a
  [Key Vault secret reference](../mirage/docs/deployment-profiles.md#environment-variable-types-effective-values-and-secrets).
- A site setting bound to an environment variable (`mspp_source` 1) no longer falls back to its static value. Give the
  variable a value in the Solution, a profile or the project.
- A web file with a Cloud Blob Address keeps its route without an exported attachment. With the storage route
  `portalWebFiles`, the address must be `<container>/<blob>` and names where the blob is read. Correct other
  addresses and [seed the blob under that key](../mirage/docs/storage-providers.md#portal-routes).
- `mirage data generate` with `--site`, `--config`, `--project` or `--source` now imports the selected source. Fix or
  drop a selection that cannot be imported.
- A state kept with `presetMode: bootstrap` takes over changed pack rules at the next start. To keep your own version
  of a rule, edit it in `/_sim/`. The comparison runs a pack's `createOwned` preset factory once at a restart.
- A reset now brings back the startup preset and the datasets of the startup profile. A test that expects only the
  imported sources must start without them.

#### Commands and scripts

- On a project with one portal, `mirage serve --project` now uses `--state DIR/FILE` as given. Move `DIR/<portal>/`
  to `DIR/` to keep the local data.
- Every command refuses an empty option value. In a script, leave the option out when its variable is unset.
- A `dry-run` runtime reports `stateFile: null`. A script that passes it to `mirage stop --state` reads `stateKey`
  instead, or stops by `--project`, `--site` or `--port`.
- `mirage stop` ends a runtime only when its record confirms every option you give, also `--repo` or `PAQVILO_REPO`,
  `--env` and `--source-profile`. Correct a script that relied on an option being ignored. Stop runtimes of the earlier
  version before you upgrade, or stop them without `--env`: their record does not name the environment.
- The stop command that `start` and `dev` print names only what is needed. A script that reads `--state`, `--runtime`,
  `--source` or `--repo` from it reads `stateFile`, `runtime` and `sourceDir` of `--json` instead.
- `render-sweep` on the state of a running Mirage ends with `StateFileInUse` when that state keeps changing for several
  seconds. Stop that Mirage then.
- With `mirage.profiles`, run `paqvilo init --refresh-editor` and apply the proposed `mirage:dev` script updates.
- `analyze` has new Azure checks: `PP-AI-001` to `PP-AI-003`, `PP-SEC-005`, more headers in `FLOW-SEC-002` and Logic
  Apps in ARM templates. Finding counts can change, and a CI run with `--fail-on warning` can start to fail.
- `bootstrap-report` lists each finding once. Update a script that counts findings.
- `generatedAt` and `summary.timings` of `mirage bootstrap-report` and `elapsedMs` of `lense doctor` are printed only
  with `--timings`. Add it to a script that reads them.
- Reports list errors first, then warnings, then hints, in JSON and text. Select a finding by rule, code or file, not
  by its position. The finding lines of the `bootstrap-report` text now start with the severity and the code.
- In JSON, `ok` is `true` exactly when the command exits with 0. A strict report with findings has `ok: false` and no
  `error`. Check `error` for a command that could not run.
- `mirage start`, `dev` and `serve` refuse a repeated single-value option; the last value no longer wins. Remove the
  extra value from a command or script. Existing npm scripts keep working: `npm run start -- --preset alt` still
  replaces the preset of the script. Replace `npm run mirage:dev:debug -- --debug-port <n>` by
  `npm run mirage:dev -- --debug-port <n>`. A script runner other than npm may need the option removed from the script.
- `mirage inspect` refuses an unknown `--preset-mode`, and so does `mirage serve`. With `--json` its failures now have
  the codes of `lense mirage inspect`: `invalid_argument`, `configuration_error` or `command_failed` instead of
  `MIRAGE_FAILED`. A missing `--config` file is `CONFIG_NOT_FOUND` in every Mirage command that reads it; `status` and
  `stop` still find the runtimes of a removed catalogue. `lense mirage inspect` now also refuses `--portal` without
  `--project`, and `--source` or `--solution-root` beside `--project`.
- `paqvilo mirage inspect` resolves the catalogue as `lense mirage inspect` does. For a site with `mirage.project` it now
  reports that project, not the site's portal source: pass `--source` to inspect one export. Beside `--source` or
  `--project` it refuses an unknown `--env` or `--site`, and a `--source` folder that is no portal export fails with
  `source_not_portal_extract` instead of a report. Correct such a call.
- `mirage demo` refuses a repeated option, and the `mirage capture-*` commands refuse `--preset` also with `--help`.
  Give each option once and pass `--preset` to `mirage serve`.
- A file named `<name>.local.yml`, `.local.yaml` or `.local.json` beside a version 2 project file is now read and checked
  as its personal settings. Rename a file that is not meant as an override.
- Add `*.local.yml`, `*.local.yaml` and `*.local.json` to the `.gitignore` of an existing project before you use a local
  project file. `paqvilo init --check` now fails for a local project file, or a state folder chosen with `stateFile` or
  `stateDirectory`, that Git does not ignore.
- A standalone project that names a `catalogue` (or `extends`) and is started with `--project` now takes the
  `mirage.port` of that site. Set `port` in the project file to keep another port. A site that links the project keeps
  its own `mirage.port`.

#### Tests and administration clients

- In `paqvilo/mirage/testing`, a visitor's `json().traceId` is the trace ID. Read the audit ID from `auditId`.
- The same helpers report a lost or silent runtime as `RuntimeUnreachable`, `RuntimeTimeout` or
  `RuntimeConnectionLost`. Check `error.code`, not `TypeError` or `fetch failed`.
- `PATCH /config`, `POST /reset`, `POST /reload` and `POST /presets/<id>/apply` answer a small receipt. Add `?full=1`
  to read the state from the answer, or `?summary=1` for its summary.
- `GET /_sim/api/state?summary=1` no longer carries mappings, operations and content snippets. Read
  `/_sim/api/mappings`, `/_sim/api/operations` and `/_sim/api/portal-snippets`. `status.capabilityReport` is now
  `capabilityReport`.
- Through `/_sim/api/records`, declare a column in the table mapping before you write it, also for a table your
  Solutions export only in part. Owner columns need no declaration, unless the table is organization-owned. Keep `pageSize` at 100 or
  less for records and audit, and send no unknown query parameters.
- Administration error codes are PascalCase, such as `NotFound`. Send `content-type: application/json` with every
  body.
- Public functions refuse an option they do not know, or one that would have no effect, with a `TypeError` that
  [names it](public-api.md). Before, it was ignored. Correct or remove the option and check the test around it: for
  example `createPortalSession({ contact })` was an anonymous visitor. An entry of `additionalPortals` is checked too, and
  so are the functions of `paqvilo/dataverse`.
- Do not pass the parsed options of your own command line to `loadCatalogue`, `loadConfig`, `loadDevTargets` or
  `resolveCatalogue`: pass only the selection options they accept, and `checkSource` and `resolveSources` in the third
  argument of `loadConfig` and `loadDevTargets`. `resolveMirageConfig` takes `{ configDir, sourceRoot, sourceDir }`
  and `analysis`, not a whole catalogue: replace `resolveMirageConfig(site.mirage, { ...catalogue, sourceDir })` by
  `resolveMirageConfig(site.mirage, { configDir: catalogue.configDir, sourceRoot: catalogue.sourceRoot, sourceDir })`.
- A TypeScript project that declared `paqvilo/…` modules itself can remove those declarations. The real types can show
  errors that `any` hid.

#### Pages and forms

- An output encodes text from `request`, `params` and `user` once, before its first filter. Remove `escape` where a page now
  shows `&amp;lt;`.
- Mirage now encodes an assigned text as a hosted site does: on each line of a template, the last `assign` that starts with
  `request`, and the same for `params` and `user`. A search page with `{% assign q = request.params.q | default: '' %}` on
  its own line now prints and queries `a&amp;b`, and the query finds `a&b`. If a later `assign` on the same line starts with
  the same object, the earlier value stays as sent.
- Everything else takes the text as sent, as on a hosted site: filter arguments, `include` parameters, `cycle`, loops over a
  list of `user`, and every earlier `assign` on a line. Add `escape` to these outputs. Inside `fetchxml`, `a&b` breaks such a
  query and a visitor can change it. Add `escape` there too. The guide has the whole rule and says which forms were recorded:
  [Text from the request and the user](../mirage/docs/liquid-parity.md#text-from-the-request-and-the-user).
- Write each `assign` of a request or `user` value on a line of its own. With a filter in it, the site writes `| encode`
  before the first `|` after the first `assign` of the line, also in plain text or a script. A minified page can show that text.
- The Liquid filter `json` does nothing, as on a hosted site: no quotation marks, no escapes, no commas in a list, and
  nothing for a missing value. In a template that builds JSON or JavaScript with it, write the marks and the escapes
  yourself. `paqvilo mirage liquid-inventory --portal <export>` lists the uses. See
  [The json filter](../mirage/docs/liquid-parity.md#the-json-filter).
- The Liquid filter `currency` takes no culture alone and answers a `Liquid syntax error`, as a hosted site does. Write
  `format: 'C', 'de-DE'` instead of `currency: 'de-DE'`. `format: 'P'` prints `50.00%` without a space, and
  `base_currency` uses the symbol of the base currency. There is no `percent` filter: write `format: 'P0'`.
- After such an `assign`, with or without a filter, a value equals only its encoded text (`'a&amp;b'`), also for `user`
  text. Compare `request.params.x` directly, or compare the encoded text.
- A loop over `request.params` prints no names and no values. Read each parameter by its name. `request.params | json` no
  longer lists cookies; read a cookie by its name too.
- A Liquid tag ends at its first `%}`, also inside quotes. Move a `%}` out of a quoted text.
- A page request with markup in a query value (`<b`, `&#`) or with `<`, `>` or `&` in its path answers 500, as a hosted
  site does. A web file with `&` in its name is refused too. Correct tests that expect the page. Send a FetchXML paging cookie in a form post. `observed.requestValidation: diagnostic` turns this
  [rule](../mirage/docs/liquid-parity.md#refused-page-addresses) off.
- A form with an empty required file is saved, and so is one with an empty required lookup when page script removed the
  client check. Check both on the server, for example in a plug-in. A drop-down lookup is refused.
- A URL-encoded POST to a page without a form target answers the page, not 400.
- Update tests that compare the old date format message.
- Ordinary portal pages use browser load timing. If a load handler depends on jQuery ready callbacks, enable
  [`mirage.compat.jqueryReadyBeforeLoad`](configuration.md#local-assets-and-compatibility).
- A code component's [table metadata request](../mirage/docs/code-components.md#table-metadata) (`getEntityMetadata`)
  now answers 403 `9004010E` by default. Handle the rejection.

#### Queries and Web API

Test portal and Dataverse clients separately. For a write, check the stored row as well as the response.

- Literal FetchXML `ne` and `neq` now match stored nulls in numeric, money, Boolean and choice columns. `not-like`,
  `not-begin-with`, `not-end-with` and `not-in` return rows with an empty column too. Add a `not-null` condition where
  a page or plug-in must not get them. In the Dataverse Web API's `fetchXml`, in plug-in queries and in reads of a
  portal visitor under enhanced authorization, a condition on a column that column security hides now matches no row,
  also with `null` and `not-null`. `$filter` in the Dataverse Web API follows the same rule.
- FetchXML that is not well-formed is refused, such as a `<` in an attribute value. Write `&lt;`.
- A scoped portal read returns each row once. Remove code that filters repeated rows and correct tests that count
  them. The finding `PERMISSION_QUERY_DISTINCT_FORCED` replaces `PERMISSION_QUERY_ROW_MULTIPLICATION`.
- A Liquid `fetchxml` query with a join under a Global permission can return a row once per joined row. Add
  `distinct="true"` where needed. In tests that compare `q.xml`, expect that a query granted by a permission also
  gets `count="5000"` and `page="1"` when it names no page size or page, and that `neq` is written as `ne`. A joined table
  under Parent permissions of a contact shows them as a filter in its `link-entity`.
- A plug-in step on a portal `/_api` read receives a `FetchExpression`.
- A portal FetchXML query that uses a column of a table without the Web API enabled answers 403 `90040101`, not 404.
- A portal FetchXML answer also contains a column that the query uses only for ordering. Correct tests that compare whole
  rows.
- The portal Web API accepts a lookup bind or a lookup's `$ref` that names another existing entity set. Correct tests that
  expect 400, or 404 for an unknown entity set. A `$ref` to a missing row answers 404.
- Follow the returned `@odata.nextLink` and repeat `Prefer: odata.maxpagesize=N` on each
  [Dataverse request](../mirage/docs/dataverse-api.md#queries-and-metadata).
  [Portal paging](../mirage/docs/dataverse-parity.md#portal-web-api-paging) depends on permissions and site behaviour.
  Recheck tests that assume a filter or page boundary.
- Include `@odata.type` on each standard-table target of `CreateMultiple`, `UpdateMultiple` and `UpsertMultiple`, or
  the request answers 400. See [bulk requests](../mirage/docs/dataverse-api.md#records-and-bulk).
- Send one `UpdateMultiple` entry per row, with its final values. When entries repeat a row, their columns are merged, the
  first value of a column stays. A `statecode` counts only when the last entry and an earlier one carry it: in the last entry
  alone it answers 400, elsewhere it is ignored. A `statuscode` sent without `statecode` must fit the stored state of its
  row, whatever state another entry sets. `UpsertMultiple` merges the entries of an existing row the same way and answers 412
  for a new row named twice.
- A SOAP client that reads the XML itself finds no `i:type` on the `ExecuteResult` of a generic `OrganizationRequest`.
  Read `ResponseName`. An SDK client needs no change.
- Send both `scheduledstart` and `scheduledend` when you move an appointment.
- A Web API operation of Dataverse or Dynamics 365 that is not simulated, such as `CloseIncident`, answers 501 instead of 404.
- The `managedidentity.subjectscope` label of value 1 is `EnviornmentScope`, as the table reference spells it.
- `TriggerServiceEndpointCheck` accepts contracts 7 and 9. Update a test that expects the refusal.
- When [comparing Dataverse responses](../mirage/docs/dataverse-api.md#record-and-compare-web-api-responses), expect
  generated IDs, timestamps and ETags to differ between runs.

#### Plug-ins, flows and companions

- The default HTTP clients of CLR plug-ins refuse external destinations. Route them to a local service with
  [`pluginOutbound`](../mirage/docs/dataverse-plugins.md#clr-plug-in-http). On Windows, also remove a custom proxy
  setting from a mapped request.
- When a service called by a synchronous step changes the row that step is writing, the write fails with HTTP 409.
- The designer steps of a [custom process action](../mirage/docs/dataverse-plugins.md#custom-apis-and-dataverse-functions)
  now run. Remove a pack rule that models the same steps, or its changes are made twice. A `customApis` handler for the
  action still replaces the steps.
- A companion with `managedIdentity` cannot also set `IDENTITY_ENDPOINT`, `IDENTITY_HEADER`, `IMDS_ENDPOINT`,
  `AZURE_POD_IDENTITY_AUTHORITY_HOST` or `AZURE_CLIENT_ID`. Remove your own token setup.
- A companion that refuses calls to other hosts gets no proxy settings, not even for a proxy on loopback.
  `COMPANION_PROXY_IGNORED` names the variables. Let such a service connect to its local endpoints directly.
- `POST /_sim/api/flow-runs` answers 403 `LocalBackendPermissionDenied` with the run ID when the grants of a flow refuse
  an action. Update a script that checks for 400 `LocalFlowFailed`.
- A flow with an invalid `If` or `Until` condition, also on a branch that never ran, is unsupported before it runs.
  Fix the condition, mock the action or disable the flow.

### What changed

#### Setup, projects and commands

- Choose export folders, check prerequisites and recover an unfinished configuration on a narrow or wide screen.
  Locked defaults and shared settings stay intact when you edit an individual profile.
  [Select existing worktrees](configuration.md#choose-an-existing-checkout-for-each-environment) per environment for
  the portal, Solution exports and plug-in builds. Paqvilo reads local edits and leaves each branch in place.
- `mirage.startupTimeout`, `mirage.preStart` and `mirage.nodeHeapMb` set the
  [start-up limit, commands before a start and the heap](configuration.md#start-commands-and-limits).
- Errors name what they are about and what to do next, and a mistyped command or option names the closest one.
  `--help` lists exactly the options a command accepts.
- `preStart` commands run after the services of a killed runtime have ended, and a shutdown request during the start
  stops the start.
- Every `--json` result has `schemaVersion` and `ok`, with the other fields where they were, and `--help --json` works for
  every command ([JSON documents](cli.md#output-and-exit-status)). `paqvilo dataverse --version` prints the toolkit version.
- `mirage inspect` and `lense mirage inspect` accept the same options and print the same report. With `--project`, it
  names the sources it cannot read.
- `mirage status`, `start`, `dev` and `whoami` show [what a runtime runs](../mirage/docs/toolkit-integration.md#what-status-shows):
  profile, persona, plug-in mode, companions, uptime and version, in JSON under `running`. `status` names the settings
  that changed since the start and says when a restart is needed. `whoami` also shows the state file.
- The printed stop command keeps working after you edit the runtime kind, source or project of the site, or rename the
  site: `mirage stop` with `--port` selects the runtime recorded there.
- `mirage inspect` checks the same startup preset and settings as `mirage preflight` and reads the same Solutions.
  `paqvilo mirage` passes Node options such as `--import` to the program it starts.
- `--browser-profile` selects the browser profile in every command.
- A command whose output reader closes early ends without a stack trace. A slow stop says what it waits for.
- `init --refresh-editor --workspace-only` works in a hand-written project, and a refresh adds editor tasks for
  standalone project files.
- A version 2 project file can set `port`, `stateFile` and `browser`, so `mirage start`, `dev` and `serve --project` need
  no options for them ([project settings](configuration.md#port-state-file-and-browser)). Two projects whose `stateFile`
  lies in one folder are refused with 409 `StateFolderInUse`.
- A [personal `<name>.local.yml`](configuration.md#personal-project-settings) beside a version 2 project file is merged
  over it. New projects ignore it in Git, and `mirage inspect` and Setup name it.
- The package contains JSON Schemas for catalogues and project files in `schemas/`. Editors complete settings and mark
  unknown keys offline through a comment that `paqvilo init` and `mirage init` write into new files.
- `mirage status` and `mirage stop` find the runtime of a project whose file has a mistake.
- `paqvilo lense list --settings` prints the port of the linked project file, and resolving a catalogue no longer fails
  for a standalone site with a linked project.

#### Lense

- Inspect a selected element, compare sources and return to the originating control with the keyboard. Each panel tab
  keeps its own search. The [Lense guide](lense.md) explains when a change can be applied in the browser and when it
  needs deployment. Actions on a live portal can still change live data.
- Source inspection no longer fails when the selected deployment profile maps no Pages file.

#### Mirage administration and testing

- Follow a request in [Activity](../mirage/docs/tracing.md) and check the steps behind a permission decision. Open queue
  or outbox details on demand. Changing views no longer lets an earlier response replace your current selection.
- In a Power Pages preview, **Tweaks → Data presets** finds and reviews a preset. **Apply now** replaces the sections
  it supplies for everyone using that runtime. Check
  [where edits are saved](../mirage/docs/sim-administration.md#data-presets) before switching.
- [Switch several rules](../mirage/docs/sim-administration.md#switch-declarative-rules-together) or
  [several operations](../mirage/docs/operations.md#change-several-operations-at-once) in one request. Persisted
  runtimes can undo the latest batch after a restart. In dry-run mode, undo before stopping.
  `PATCH /_sim/api/environment/variables` sets and clears several overrides in one reload.
- `GET /_sim/api/openapi.json` describes every administration route. A known route answers a wrong method with 405,
  and a missing record with 404. A request body that is too large gets its 413 answer instead of a closed connection.
  Every diagnostic has a severity.
- `connectRuntime` can read and change operations and plug-in rules, also on a standalone runtime.
- `createSimulator`, `createMirageContext` and `preflight` start or read
  [a configured site or project](public-api.md#start-a-configured-site-or-project): pass `config` and `site`, or
  `projectFile`. `profile` applies a startup profile of the site. `loadProjectConfig(file)` returns a resolved project
  file.
- A `signal` [cancels a start](public-api.md#cancel-a-start). The call rejects with an `AbortError` and closes what it
  opened.
- Every public entry point ships TypeScript declarations, and the [guide](public-api.md#the-simulator-object) lists every
  member of the object that `createSimulator` returns.
- `mirage operations list` shows the steps, flows and server logic of a running runtime with their effective mode, and
  `mirage operations set` [changes one or every uploaded step](../mirage/docs/operations.md#from-the-command-line).

#### Data packs, profiles and state

- [Startup profiles](../mirage/docs/data-packs.md#startup-profiles) apply each dataset once across portals. Each slice
  can register plug-in rules, record its provenance, patch existing records, refine persona groups and grant
  permissions. A profile can build on another with `extends`, and catalogue files accept YAML merge keys.
- The `operations` setting and packs give flows, plug-in steps and server logic
  [default modes](../mirage/docs/operations.md#default-modes). `operationGroups` names sets that profiles and companions
  share.
- A kept state follows the rules of the loaded pack, and a changed dataset is reported.
  A start that is refused leaves the saved state as it was. `--refresh-dataset <id>` [replaces one dataset](../mirage/docs/data-packs.md#changed-packs-and-kept-state) and keeps
  the rest. `mirage preflight` compares a saved state with the loaded packs.
- Dataset errors have stable `DATASET_…` codes and name the row. Dataset functions receive the portal, the metadata and
  a `records` writer for [paged record storage](../mirage/docs/state-storage.md#paged-record-storage).
- `copyState(from, to)` copies a closed state with its files, `createSimulator({ seedState, stateFile })` starts from
  such a copy, and `stateFileHolder(file)` tells which Mirage holds a state file.
- A pack `flowIdentities` entry can run a flow with the security roles of a local user.
- `personaGroups` filters only the persona lists. A key, a scenario or a link to a hidden persona works, and **Show all
  groups** in the pickers and in the Lense panel lists the rest. `extends` also finds a profile in the shared defaults.
- A `pages` entry of a deployment profile can be a module that computes the patches.

#### Companion and local services

- `localResources` loads local files instead of external scripts, style sheets and frames, with or without
  `confinePortalPages`.
- Portal profiles and [standalone projects](../mirage/docs/standalone-organization.md#companion-services) can start
  trusted [companions](../mirage/docs/data-packs.md#companion-services) on free loopback ports. URL rewrites, operation
  modes, environment overrides and rule switches last only while the services are attached.
- A companion can get a local managed identity, write a masked log file, take a standard input that closes with the
  runtime and refuse calls to other hosts ([outbound guard](../mirage/docs/data-packs.md#outbound-guard)).
- Companions and Code App dev servers no longer stay behind when a terminal closes or a command is killed. Paqvilo
  never signals a process it cannot identify.
- [Azure SDK endpoints](../mirage/docs/azure-sdk-endpoints.md) serve unmodified Azure Blob, Queue, Table and Service
  Bus clients from the same local data as flows, web hooks and the message bus, without Docker or an emulator.
  Companions receive the connection strings.
- A paged blob search by index tags returns every match, and a scheduled message can be cancelled after a data reset.
- The local message bus declares queues, topics and subscriptions and supports deferral, lock renewal, scheduled
  messages and time to live.

#### Pages, forms and queries

- Check lookup views, many-to-many subgrids and responsive forms against your export. Distinct queries can page by
  cookie when the projected row keys are unambiguous.
- Request text, `request.url`, unpaired quotes in Liquid tags and DateOnly postbacks behave as on a hosted site.
- A lookup value that a form cannot bind names the column, the table and the candidate relationships.
- The [contact access example](../examples/implicit-grant/README.md) shows how to verify a portal ID token and check a
  contact's current Dataverse permission.

#### Dataverse Web API, SDK and SOAP

- [Create related rows](../mirage/docs/dataverse-api.md#creating-related-rows) with binds to a parent or an earlier
  sibling. Multipart batches accept LF line endings and spaces in query expressions. Read custom many-to-many links
  through the intersect entity set and change them through `$ref`. A many-to-many `$expand` reads beside a nested
  lookup.
- [Replace a note's attachment](../mirage/docs/dataverse-api.md#files-and-images) with a block upload that keeps the
  note ID. A customised standard table keeps its image and file columns.
- The local [managed identity](../mirage/docs/dataverse-api.md#managed-identity-and-federated-credentials) issues
  tokens for registered applications.
- SOAP runs `CreateMultiple`, `UpsertMultiple`, `DeleteMultiple` and `RetrievePrincipalAccess`, and accepts a base
  `OrganizationRequest` and `SdkClientVersion` in any letter case. An SDK client now reads the responses of an
  `ExecuteTransaction` with `ReturnResponses`; before, its collection was empty.
- An SDK `EntityReference` with another table's name is accepted where the relationship has one possible target.
  `UpdateMultiple` works on rows that store `{ value, label }` choices.
- The error of a FetchXML join that passes the local row limit names the link and the `FetchJoinRowLimit` setting.
- A Web API call that names a platform message Mirage does not run there still answers 404. `OPERATION_NOT_SIMULATED` in the
  diagnostics list names it once; a mistyped name has no entry.

#### Plug-ins and flows

- A CLR plug-in can [call back into Mirage](../mirage/docs/dataverse-plugins.md#service-callbacks-during-clr-execution)
  to get a token, read committed rows and commit a batch. Each successful SDK write of an asynchronous step survives a
  later exception in that step. Synchronous steps still roll back with the parent write.
- Activated custom process actions can be called and run their designer steps as the calling user, also from an SDK
  `Execute`. When a step cannot be interpreted, none runs and `CUSTOM_PROCESS_ACTION_STEPS_SKIPPED` names the reason.
- A trusted handler can store, read and clear File and Image columns, also with the Azurite provider. The `secondary`
  actions of a rule accept `uploadFile` and `deleteFile`.
  `readSolutionPluginAssemblies(roots)` lists the assemblies registered in Solutions.
- A plug-in step of a read that writes no longer drops rows that another request commits meanwhile.
- List source folders of several repositories in `pluginAssemblySources`; `exclude` and `compare: content` narrow the
  stale-build check, which names the project and only the affected assemblies. The check follows the project's removed and
  excluded files, conditions and `Directory.Build` files. `PLUGIN_ASSEMBLY_BUILD_UNCERTAIN` names a changed file that only
  a build can place. A registered assembly without a local build is reported.
- `${origin}` in `pluginOutbound.rewrites[].to` and `environmentVariables` names the runtime itself, also in a deployment
  profile file.
- Cloud flow conditions take one or more operands. An `outbox` connection records Teams and mail actions without a
  pack. Preflight lists the grants each flow needs. An `execute` grant matches an action name with or without the
  `Microsoft.Dynamics.CRM.` prefix.
- Saved background work runs after the next start is complete, so it is no longer lost or cancelled.
- A start removes the CLR directories that ended runtimes left in `.paqvilo/plugin-assemblies`, also those of an older
  Mirage. `PLUGIN_CLR_FOLDERS_KEPT` names the ones [a live process may still use](../mirage/docs/dataverse-plugins.md#uploaded-assemblies-run-by-default).

#### Checks and reports

- `--summary` on `analyze`, `lense doctor`, `lense audit`, `lense list`, `mirage preflight`, `bootstrap-report` and
  `liquid-inventory` prints the verdict, the counts and the errors only. `--min-severity` on `analyze` and `lense doctor`
  leaves out lower findings. Exit codes do not change.
- `mirage bootstrap-report` and `lense doctor` each print the same report on every run over the same sources.
- Text reports print names, messages and paths of a source without control characters.
- `mirage preflight` reports a missing .NET SDK and a stale or missing plug-in build, and accepts a standalone project
  without Solutions. `PLUGIN_STEP_UNSUPPORTED` names only the steps that this configuration cannot run.
- `mirage bootstrap-report` for a portal and `mirage inspect` name every plug-in step that does not run, with its mode
  and the reason, for example `PLUGIN_STEP_PLACEHOLDER`.
- `analyze` hints at a flow input that starts with an escaped expression, such as `@@item(` (`FLOW-EXPR-003`).
- `mirage bootstrap-report` sizes the local tables. It also accepts API and model-driven projects and lists their
  plug-in assemblies and steps.
- `mirage render-sweep` takes [expected cases and a baseline of known failures](../mirage/docs/liquid-parity.md#render-sweep-cases-and-baseline), and
  `--published-only`.
- `mirage.observed.evidence` accepts one text per setting. An observed value that changes nothing is reported.

#### Speed and large projects

- Page rendering no longer slows down with the number of source records, template lookups take one step, and large
  Web API and FetchXML reads derive table metadata once.
- A changed portal file reloads without reading the Solutions again, and pages keep answering during a full source
  reload.
- A state file may lie in a folder with sources: edits there reload, and only the files Mirage writes are left out.
  Before, sources in that folder did not reload.
- Background jobs, restarts, uploads and a plain `transact()` append changed rows to the
  [state journal](../mirage/docs/state-storage.md#how-the-journal-stays-small) instead of rewriting the state file. A
  journal that cannot be compacted is reported as `STATE_COMPACTION_FAILED`.
  Reset works on large states, and paged tables accept plug-in steps, flows and rules.
- [Static analysis](static-analysis.md) follows `extends` and `site` in standalone project files and recognizes
  exported service endpoints. Source inspection bounds file reads; see
  [runtime loading](../mirage/docs/runtime-performance.md).

#### Contributors

- [Local checks](../CONTRIBUTING.md#local-validation) can compare a topic against its release branch. If a
  single-branch clone lacks that history, validation explains how to fetch it before the costly jobs start.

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
