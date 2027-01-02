# Sources and bootstrap

The importer accepts portal YAML records with `adx_` or `mspp_` keys, enhanced unpacked component XML, and short-key
`.powerpages-site` exports. PAC 2.13.1 `pac pages download` writes `adx_` keys for both data models (`--modelVersion 2`
or `Enhanced` included), so an `adx_` export does not record its data model: its tables are read as the standard data model
unless `dataModel` is set, and the defaults that follow the data model apply only when it is set
([how to find it](../../docs/configuration.md#which-data-model-does-your-site-use)). The `mspp_` layout, read as the enhanced data model, is not written by PAC 2.13.1.
The importer resolves record IDs, relationships, languages, settings, snippets, forms, lists, permissions and web files. Use a separate source folder for each site. An enhanced Solution with records owned by different sites is
refused. Its site and language records (`powerpagesites.xml`, `powerpagesitelanguages.xml`) are read only from
`Assets/` (or the root) of the folder that holds `powerpagecomponents/`, which may sit below the source folder, as Lense
reads them; a copy elsewhere is ignored and reported as `ENHANCED_SITE_METADATA_IGNORED`. A component file that cannot
be parsed is skipped with a diagnostic and the rest of the Solution loads. `serve` also requires a recognized page.

Solution roots contribute table/entity-set identities, columns, relationships, views, system forms, choices, environment
variables and permission relationships. By default (`solutionOrder: derived`) a root that holds the full definition of a
table comes before the roots that only extend it, and roots without such a dependency keep their listed order. The later
layer wins, so list the Solution that should win last. Solutions in one root folder, and roots found beside the portal
repository, are ordered by name. That repository is the checkout Git finds for the portal folder: the search passes a
`.git` folder that is no repository, as Git does, and ends where `GIT_CEILING_DIRECTORIES` ends Git's. A portal in no
checkout has no discovered roots.
`solutionOrder: explicit` keeps the listed order alone, and doctor reports where it
differs from the dependency order. Source caches are keyed by physical file properties and
implementation fingerprints; local state and source provenance remain distinct.

A root is an unpacked Solution folder, a folder that holds unpacked Solutions, a Solution ZIP or an XML metadata file.
`solutionRoots` of a site, `solutions[].path` of a project file and `--solution-root` take each of them. A ZIP that is
exported again is reloaded as a changed folder is.

Every selected root must be readable. `createSimulator()`, `mirage serve` and `mirage start` refuse a root that cannot be
read and name its path; `importSolutionData()` rejects with the same code:

| Root                                                                                   | Code                          |
| -------------------------------------------------------------------------------------- | ----------------------------- |
| does not exist                                                                         | `SOLUTION_ROOT_READ_FAILED`   |
| is a file that is no XML or ZIP                                                        | `SOLUTION_ROOT_UNSUPPORTED`   |
| is a folder without read permission                                                    | `SOLUTION_FOLDER_READ_FAILED` |
| is a corrupt ZIP, or holds only a malformed `Other/Solution.xml` or other metadata XML | `SOLUTION_XML_INVALID`        |
| holds only a malformed `solution.yml`                                                  | `SOLUTION_YAML_INVALID`       |

A root that can be read and holds no Solution yet (an empty folder, or a folder or ZIP without a Solution part) does not
stop the start. The warning `SOLUTION_ROOT_EMPTY` names it in `diagnostics` and preflight, and `start`, `serve` and
`status` list its path (`emptySolutionRoots` in JSON). The next reload reads a Solution added to the folder. A reload that
finds a root emptied since the last one is rejected, as for a root that cannot be read.

The finding carries the path in `root`. A malformed file beside metadata that can be read is a finding without `root` and
does not stop the start. In a ZIP this holds for a connector, connection reference or environment variable value file saved
as UTF-16: the rest of the ZIP is used. `importSolutionData(roots, { allowUnreadableRoots: true })` imports the other
roots and lists the finding in `diagnostics`, as `bootstrap-report`, `webapi-inventory` and
[preflight](capabilities-and-preflight.md), where it blocks, do. Roots that Mirage discovers next to the portal
repository were not selected: one that supplies nothing is left out.

`importSolutionData()` (also its `schema`) and `importSolutionMetadata()` expose `contentFingerprint`, a SHA-256 of
selected layer order, exported logical Solution name/version, normalized relative filenames and file byte hashes,
qualified by LCID. The files are the scanned metadata documents plus every file below the top-level `Workflows`,
`WebResources`, `customapis`, `fxexpressions`, `duplicaterules`, `Controls`, `powerpagecomponents` and
`PluginAssemblies` folders (folder names match without case), from unpacked directories and Solution ZIPs alike, so
workflow XAML, cloud-flow JSON, web resources, custom APIs, Power Fx expressions, duplicate rules, PCF controls, portal
components and plug-in assemblies are covered; other files in a layer are not. Moving or renaming the checkout root
preserves it; changing bytes, a relative filename, logical Solution identity or layer order changes it. Layers without a
manifest use their ordered position, not the checkout directory name. The existing `fingerprint` retains physical source
identity for location-bound caches. Content identity describes imported Solution sources, not deployed state, project
observations or separately mapped plug-in source files.

Bootstrap preserves configuration but creates no business records: `data scaffold` generates deterministic rows from
metadata and packs supply project behaviour. State writes follow the
[state integrity protocol](state-storage.md#write-integrity).

**Reloads.** A watch reload refreshes changed configuration and metadata without overwriting authoritative local state.

- When only files of the portal export (or of the active profile's `pages` section) changed, a portal reload is a
  **content reload**: Mirage imports the changed files, updates the pages, templates, snippets, settings and web files,
  and keeps the Solutions, the permissions and the stored rows. It reads no Solution file and saves no state. Its
  result is the same as that of a full reload.
- The rows of the portal tables (`adx_webtemplate`, `adx_contentsnippet` and others) follow the export in memory, also
  when it gained or lost a record. Every start derives them from the export again, so nothing is lost when the process
  is killed. The next write of anything else saves them too. Until then the state file, and a copy of it, holds the
  rows of the last save. What a visitor changes in these tables is saved by that change and stays.
- A content reload looks at the files the watcher reported. It compares every file of the export after an added,
  removed or renamed file, after more than 50 changes at once, and for the first reload after a start.
  `POST /_sim/api/reload` always does. The watcher does not report files in `node_modules` folders of the export, nor
  files in `bin` and `obj` folders other than YAML, HTML, CSS and JavaScript (a page folder can have such a name): a
  reload compares the ones it knows each time, and finds such a folder that is new when it compares every file.
- When the operating system reports that file events were lost, the watcher compares the watched files and reloads what
  changed. A notice about files that did not change starts no reload. Until the comparison is done every reload is full.
- **New tables.** At a start on a kept state and at a full reload Mirage adds what the state lacks of the tables that
  the sources name: those of the Solutions, and those in table permissions, FetchXML templates, basic forms, lists and
  enabled Web API settings. A mapping or a table with rows that the state has stays as it is. A table that no selected
  Solution defines gets an inferred mapping and the finding `TABLE_METADATA_MISSING`, which is gone once a Solution
  defines the table, you or a [dataset](data-packs.md#the-primary-key-of-a-table) give it another entity set or primary
  key, or the portal no longer names it.
  When a Liquid query reads a table whose name and key were guessed, check Activity for
  `LIQUID_FETCH_INFERRED_TABLE`. The finding identifies the query, template and line when available. Check the
  spelling of both the root table and its links. A result of zero rows can come from an empty inferred table.
  Correcting a template keeps the old table in state so that a reload cannot discard any rows you added.
- Every other change gets a **full reload**: a Solution, plug-in or control file; a website, language, web role, table or
  column permission, access rule or publishing state; a `Webapi/<table>/enabled` setting; a page part
  that names a table no Solution defines and none did before; a change of the data presets;
  and any change that Mirage cannot prove to concern pages only. `POST /_sim/api/reload` always uses the full reload.
- The table permissions have a source of their own. By default (`permissionSource: configured`) the first start copies
  the exported table permissions into the local state, where `/_sim/` can edit them, and a later edit of the export does
  not change the copies. The `PERMISSION_COPIES_DIFFER` warning names the permissions that differ from the export, after
  a reload and after a start on a saved state. To apply the export, choose **Imported portal grants** (`exported`) or
  **Imported grants + local additions** (`combined`) as the grant source on the Access page. Several portals in one
  organization use `combined` by default. With `configured`, each of them has the copies of its own export, whichever
  portal starts first and also when it starts alone; a portal that joins later gets its copies then. The source only
  decides which permissions count: the local copies and rules stay in the state (`configuredPermissions`) with all your
  changes, and count again when you choose `configured`. To copy the export anew, reset the state.
- A preset with a `permissions` list replaces the local copies and rules. When it names `exported` or `combined`, or the
  state uses one of them, and its list holds no copy of an exported permission, the list adds local rules only: the state
  also gets copies of the export, and `configured` has both. With `configured` the list is all there is. If `configured`
  leaves no permission at all, the `PERMISSION_COPIES_DIFFER` warning says so. Reset the state to copy the export again;
  a reset also drops your local data changes.
- A local copy that you switch off in `/_sim/` stays off after a restart, a reload, a variable change, a preset without
  permissions, another grant source and an import of the state, until you switch it on. A reset and a preset with
  permissions replace the copies. A copy that Mirage closes itself has a `disabledReason`, for example a relationship that no Solution
  defines or a missing web role; it opens again when the reason is gone, with all its web roles. To keep such a copy off,
  remove `disabledReason` in the editor or write your own, or send only `enabled: false` to `/_sim/api/permissions/<id>`.
  You can always send your own `disabledReason` with `enabled: false`: the copy stays off and keeps your text.
- Mirage watches every file that an import reads, a new Solution in a watched root, and page folders named `bin` or
  `obj`. It does not watch sources that no import reads, such as the `.ts` files of a code component. When a source
  folder, or a folder above it, is replaced (a checkout, or an export tool that deletes and creates it again), Mirage
  notices it within about a second and reads all sources again.
- With several portals in one organization each portal reloads on its own, and the rows of the others stay.
- What Mirage writes itself never starts a reload: the state file with its records, lock, journal and temporary files,
  the caches, file bytes, keys, evidence and traces beside it, and the process records and logs of companion services.
  Every other file in the folder of the state file is watched, so a state file may lie beside sources. Lense makes the
  same exception for a model-driven project.
- Pages and other reads are answered from the previous sources until the new ones are complete. One response never mixes
  two versions. A page also does not wait while the reload saves. Web API reads can wait for the save, and writes wait
  until the new sources are in force.
- The reload event of a changed web file is sent as soon as the file is saved, because its bytes are read on each request.
  With `observed.contentDeliveryNetwork` it is sent once the reload has published, because the network model keeps the
  old bytes until then.
- `status.bootstrap.timings.lastReload` of `GET /_sim/api/state?summary=1` and the `SOURCES_RELOADED` diagnostic name
  the `scope`: `portal-content`, `code-components` or `full`.
- In a test, `await simulator.sourcesSettled()` resolves when the watcher has nothing left to apply. To wait for an edit,
  read its answer first and pass the `reloads` back as `after`: the promise then resolves when the edit is in force, and
  rejects with the error of the reload when it failed and is not tried again. While a source file stays held or
  refused, the file is looked at again every 30 seconds, the reload follows its release and the promise waits
  ([the simulator](../../docs/public-api.md#wait-for-a-source-edit)).

- On both hosts a reload re-registers the Solution source modules (custom APIs, duplicate rules, classic workflows with
  their activation rows, plug-in registrations, and Dataverse Functions from `fxexpressions/`; see
  [Dataverse plug-ins](dataverse-plugins.md)), removes rows a previous seed wrote whose definition is gone (state
  `dataverse.sourceSeeded` records them) and reports `SOURCE_EXTENSIONS_REFRESHED`. A reload equals a restart for these
  registrations. What you changed on them [stays](dataverse-api.md#components-that-a-request-adds) until the source changes
  that column. A definition that cannot be read fails the whole reload: the table permissions and other compiled state
  stay as they were too.
- A reload also applies the changed roles, column security profiles and masking rules of a Solution source, by the
  [rules of a start](dataverse-api.md#users-roles-and-privileges), and adds the privileges of a new table. The roles of the
  users in the settings, and the privileges you took from a built-in role, are looked at only at a start.
- When Mirage applies the Solutions again (a reload, a changed environment variable, a preset, a state import, a restart),
  what the platform adds to a table stays: the columns and answers of platform tables such as `sharepointdocument`,
  `asyncoperation` and `entity`, the managed flag of a table, column or key that an imported managed solution holds, and
  the `Failed` status of an alternate key with repeated values. A key that a reload adds is checked as at a start
  (`ALTERNATE_KEY_DUPLICATES`).
- What the metadata API made stays as well: a column of a Solution or standard table with its `CreatedOn`, `ModifiedOn`
  and `IntroducedVersion`, the default of a Yes/No column, a table label from a `PUT` or a translation file, a
  deactivated alternate key (until `ReactivateEntityKey`, or until the Solution changes its columns), and the
  relationships to tables that the API created. A relationship that a Solution defines under the same schema name
  replaces the one made through the API. A reset (`POST /_sim/api/reset`) and an imported state without `mappings` keep
  the columns, keys, labels and choices; the tables that the API created, and their relationships, go.
- A column added to a standard table has a `ColumnNumber` from 10001 up, which no other column gets later; a file column
  takes two numbers and an image column five. The order (the columns of the Solutions first, as they list them) is an
  assumption, so the numbers of your organization differ. A column that a Solution gives to its own table has no number.
  Of the platform's own columns these are recorded with number, dates and version: `accountid`, `name` and
  `emailaddress1` of `account`, and `contactid`, `accountid`, `jobtitle`, `fullname`, `emailaddress1`, `statecode` and
  `statuscode` of `contact`. All others answer `null`.
- A table that the Solutions no longer define, or no longer name in a relationship, is reported as
  `SOLUTION_MAPPING_REMOVED`. A platform table gets the platform's own definition back; any other table keeps an inferred
  one. Its rows stay, and so do the columns and the name column that a data pack declared on a table that the Solutions
  only named.
- A preset can map a table that the Solutions only name in a relationship. Its entity set, key, name column and columns
  are used, and the Solutions add their relationships. When they no longer name the table, only those relationships go,
  without a finding. A Solution that defines the table with another entity set or key is
  [refused](data-packs.md#the-primary-key-of-a-table).
- The site's own tables (`adx_webrole` or `mspp_webrole`, for example) take their columns from the portal export. A
  Solution that exports such a table, a data pack and the metadata API can add columns or define one of these; their
  definition is used. A reload derives the other columns again, so a column that left the export or the Solution leaves
  the table, and one with other values can get another type. `projected: true` marks the derived columns in the state.
- A full reload of unchanged sources does not write the state file.
- Every Solution re-scan (a reload, or a deployment-profile change through `PUT /_sim/api/environment/profiles`) is
  compared with the last accepted scan. A new error (for example `SOLUTION_ROOT_READ_FAILED` for a root renamed during a
  checkout, or `SOLUTION_XML_INVALID`) rejects it with 409 `SOURCE_RELOAD_REJECTED` (`SourceReloadRejected` in the API answer): portal, metadata, environment
  variables and registrations stay as they were, the watcher records `RELOAD_FAILED`, and the rejected scan never
  becomes the baseline. An error already present at startup (invalid XML, for example) does not block later reloads,
  unless a root now supplies nothing else.
- A change reported while a reload reads the sources gets a reload of its own, also when the first one failed (a
  checkout that was still writing).
- A portal source file that is listed but cannot be read, or that reads as empty although its size is not zero, refuses
  the import with `PORTAL_SOURCE_READ_FAILED`: its record, a page access rule for example, would otherwise be missing.
  The start fails, and a reload or profile change keeps the previous portal.
- A changed file that another program holds (an editor, a virus scanner, a synchronisation client) delays the reload: the
  previous sources stay in force, and the reload tries again after 0.25, 0.5, 1, 2 and 4 seconds without another save.
  After that the other changes are read without it, and a file that is still held is checked every 30 seconds and read
  once it is released. Every other failed reload of changed files is tried again at the same intervals, then with the
  next save. A YAML or XML file of the export that was just emptied counts as still being written.
- `failedReload` of `GET /_sim/api/status` on both hosts is null, or holds the `message` of the last reload when it
  failed, the time (`at`), the `files` it has still to read and whether it is `retrying`. The Mirage tab of the panel and
  the dashboard of `/_sim/` show it. The `RELOAD_FAILED` finding goes away with the reload that succeeds.
- A file that protects something refuses the import with `PORTAL_SOURCE_INVALID` when it is empty or cannot be parsed: a
  page access rule, a column permission or its profile, a publishing state or a website language. Without the file the
  portal would show what it protects. The start fails and names the file, and a reload keeps the previous portal. A
  damaged file of another kind is a finding (`invalid-yaml`, `invalid-enhanced-content` or `empty-record-file`).
  An access rule that names no page, or a page that the export does not hold, protects nothing and is reported as
  `PAGE_RULE_WITHOUT_PAGE`.
- A reload that overlaps a deployment-profile change reads the sources again for the profile that was selected.
- The portal source is whatever is on disk, so a reload that loses records is accepted. When a whole kind of portal
  record is gone (every web template, every table permission, the website record), the reload reports one
  `PORTAL_SOURCE_REMOVED` warning that lists the kinds and their previous counts; it goes away with the reload that
  finds them again.
- Data packs load at startup. A pack file saved later is reported as `PACK_FILE_CHANGED` on both hosts; restart Mirage to
  use it. A save by Mirage itself, of its state or of pack DATA, is not reported.

Project files declare portals, Solutions, reference origins and explicit pack modules. They can also set the
[port, state file and browser](../../docs/configuration.md#port-state-file-and-browser), with personal values in
`<name>.local.yml`. Site-specific `observed` settings
supply behaviour that cannot be exported, such as a deployment-specific login path or response header. Do
not use customer names as runtime selectors. Inspect `inspect`, `bootstrap-report` and `portal-matrix` JSON for imported
components, unresolved tables/fields and missing sources.

`mirage inspect` warns `PORTAL_FETCHXML_TOP_IGNORED`, with `file` and `line`, for a `<fetch>` that sets `top` in a
Liquid source (web template, page, snippet), a portal script or a server logic. The portal never applies `top` of portal
FetchXML, so a Liquid `fetchxml` block, `/_api?fetchXml=` and `RetrieveMultipleRecords` of server logic return all
matching rows, although Dataverse itself applies it. Use `count`, or OData `$top`. Comments and Solution files (saved
views, flows, workflows) are not read. The check reads the source folder within the [analysis budget](../../docs/static-analysis.md#bounded-local-inventory)
of the site (`sites.<id>.analysis.limits`); when that leaves sources out, the warning `PORTAL_FETCHXML_CHECK_INCOMPLETE`
says so. The same warning names a web file of text whose type neither its name nor its metadata tells.

`mirage inspect` warns `PORTAL_VISITOR_TEXT_UNENCODED`, with `file` and `line`, where a web template, a page copy or a content
snippet prints a visitor's text that a hosted site
[does not encode](liquid-parity.md#text-from-the-request-and-the-user): `{{- params.q }}`, an output of
`{%- assign a = params.q %}`, `{{ r['q'] }}` after `{% assign r = params %}`, an output of `{% assign a = params['q'] %}`,
`{{ request['params'].q }}`, `{{ user['fullname'] }}`, `{{ Params.q }}`, `{{ params.q | escape_once }}`, and such a text as the template of `include` or the culture of
`format`. It names only a value that is certainly one: a member of `params`, `request.url` or a name of the
user, read directly or through the only `assign` of a variable. So a template without a warning can still print such a text,
for example through `replace` or an `include` parameter.

## Bootstrap report

`mirage bootstrap-report` reads the selected sources without starting a runtime. It accepts a portal, a project file and
a catalogue site. A `dataverse-api` or `model-driven` project or site gets the same report without the portal sections:
Solution layers, tables, relationships, environment variables, plug-in assemblies and steps,
[table sizes](runtime-performance.md#table-sizes-and-heap) and findings.

- `pluginAssemblies` and `pluginSteps` are part of the report of a standalone project or site. A portal report, and
  `inspect` for every project, names each step that does not run as one finding in `diagnostics`, with `stepId`, `name`,
  `mode` and the reason: `PLUGIN_STEP_PLACEHOLDER`, `PLUGIN_STEP_SIMULATED` (a JSON mock), `PLUGIN_STEP_DISABLED`
  (information), `PLUGIN_STEP_UNSUPPORTED` or `PLUGIN_TYPE_NOT_IN_ASSEMBLY`.
  `PLUGIN_STEP_BY_RECORD` (information) names a step that runs for
  [some records](operations.md#choose-the-mode-of-a-step-by-record), with its `cases`. The text of a portal report prints them;
  when every step runs it has no plug-in line.
- `PLUGIN_STEP_UPSERT_NOT_RUN` (warning) names a step on Upsert or UpsertMultiple without a table. It runs for elastic
  tables only ([steps on Upsert](dataverse-plugins.md#steps-on-upsert)).
- `pluginSteps` lists each registered step with the status and message [preflight](capabilities-and-preflight.md) gives
  it; the text names every step that does not run. The verdict takes uploaded assemblies, data-pack handlers, web
  hooks and the default modes of the `operations` setting and the packs into account. `--profile ID` adds those of a
  catalogue startup profile. A mode chosen in `/_sim/` belongs to a running state and shows only there. So
  `PLUGIN_STEP_UNSUPPORTED` in the report, `inspect` and the runtime's diagnostics names only steps
  no configuration of this runtime can run. When a pack cannot be loaded the report says so
  (`PLUGIN_STEP_HANDLERS_UNRESOLVED`) and judges the steps from the Solution files.
- `diagnostics` lists a finding once. `origin` names the stage that found it: `portal`, `solution`, `metadata` or
  `bootstrap`, or `configuration` for a standalone project or profile file. Each has a `severity`, and errors come first.
  `--summary` prints only the counts and the errors ([findings](../../docs/cli.md#findings)).
- The report does not generate the data of the startup preset or its datasets. Only when an exported step names a handler
  that no Solution holds does it run the preset, because a `serviceendpoint` or `plugintype` row of the preset can be
  that handler.
- `--timings` adds `summary.timings` in milliseconds: `configurationMs` (start of the command and its settings),
  `portalMs`, `solutionsMs`, `modelMs`, `pluginsMs` (step verdicts), `tableSizesMs` and `reportMs`. They add up to
  `totalMs`. A standalone report has no `portalMs`. `cache` counts the Solution files that a portal report took from its
  cache.

## Solution inventory

Some Solution components are read and listed but never hosted or executed. `scanSolutionSources()` returns them as
`scan.inventory`, one for each layer that has the component. `loadOrganizationSources()` returns as `inventory` the
records in effect: one per component, from the later layer. Each record has this shape:
`{ component, componentType, id, name, version, solution, layer, source, format, dependencies: [{ component, name }], level, reason }`.
`level: 'inventory'` means the component is listed but nothing runs it. `level: 'behaviour'` means another importer
executes the component and this record only lists it. Inventory never creates a Dataverse table or row. A strict Lense
audit never counts it as coverage, and `lense list --json` shows it per site as `inventory.counts`.

| Component                                                    | componentType   | Read from                                                                                                                                                                                      | Level                                                                                                                                                                                                                                                               | Diagnostic                                                                                      |
| ------------------------------------------------------------ | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `canvasapp`                                                  | 300             | `<CanvasApps>` in Customizations.xml, `CanvasApps/*.meta.xml`, `CanvasApps/*_DocumentUri.msapp`, YAML `canvasapps/<name>/*.msapp`                                                              | behaviour when the `.msapp` source parses (logic; rendering is the `canvas:rendering` boundary, see [Canvas apps](canvas-apps.md)), else inventory                                                                                                                  | `SOLUTION_CANVAS_INVENTORY`, `SOLUTION_CANVAS_MSAPP_MISSING`, `SOLUTION_CANVAS_MSAPP_TOO_LARGE` |
| `connector`                                                  | 371             | `<Connectors>`, `Connectors/`/`connectors/` OpenAPI (`swagger`/`openapi` title, operation ids, `x-ms-*` extensions), policy template ids                                                       | contract when the OpenAPI definition compiles without diagnostics (`CONNECTOR_COMPILED_CONTRACT`), else inventory                                                                                                                                                   | `SOLUTION_CONNECTOR_INVENTORY` (inventory only)                                                 |
| `connectionreference`                                        | —               | `<connectionreferences>`, YAML `connectionreferences/`                                                                                                                                         | behaviour (seeded rows)                                                                                                                                                                                                                                             | `SOLUTION_CONNREF_UNBOUND`                                                                      |
| `environmentvariable`                                        | 380             | `environmentvariabledefinitions/` (also YAML `environment_variable_values.json`)                                                                                                               | behaviour                                                                                                                                                                                                                                                           | —                                                                                               |
| `businessprocessflow`                                        | 29              | `<Workflow>` with `Category` 4                                                                                                                                                                 | inventory                                                                                                                                                                                                                                                           | `SOLUTION_BPF_INVENTORY`                                                                        |
| `dashboard`                                                  | 60              | `<Dashboards>`, `Dashboards/` (referenced views and charts become dependencies)                                                                                                                | inventory; in the source graph and preflight, a dashboard an app hosts is behaviour when every component renders ([Model-driven apps](model-driven-apps.md))                                                                                                        | `SOLUTION_DASHBOARD_INVENTORY`                                                                  |
| `chart`                                                      | 59              | `Entities/<table>/Visualizations/`, `<SavedQueryVisualizations>`                                                                                                                               | inventory                                                                                                                                                                                                                                                           | `SOLUTION_CHART_INVENTORY`                                                                      |
| `customcontrol`                                              | 66              | `Controls/*/ControlManifest.xml` (namespace, constructor, version, control-type)                                                                                                               | behaviour                                                                                                                                                                                                                                                           | —                                                                                               |
| `webresource`                                                | 61              | `<WebResource>` of type XML (4), XSL (9), ICO (10) or RESX (12); HTML, script, style and image web resources are imported by the model-driven host ([Model-driven apps](model-driven-apps.md)) | inventory                                                                                                                                                                                                                                                           | `SOLUTION_WEBRESOURCE_INVENTORY`                                                                |
| `appaction`                                                  | —               | `AppActions/*/appaction.xml`; `onclickeventformula` and `visibilityformula` text becomes `formulas`                                                                                            | inventory when it has Power Fx, else behaviour                                                                                                                                                                                                                      | `SOLUTION_APPACTION_INVENTORY`                                                                  |
| `modernflow`                                                 | 29              | YAML `modernflows/` (flow connection references become dependencies)                                                                                                                           | behaviour (`MODERNFLOW_YAML_IMPORTED`) when its files carry the workflow id and the definition, which the flow interpreter imports; else inventory                                                                                                                  | `SOLUTION_MODERNFLOW_INVENTORY`                                                                 |
| `role`, `fieldsecurityprofile`                               | 20, 70          | `Roles/` and YAML `roles/` (`<RolePrivileges>`), `<FieldSecurityProfiles>` and YAML `fieldsecurityprofiles/` (`<FieldPermissions>`)                                                            | behaviour: imported into the security tables; inventory with `ROLE_NOT_IMPORTED` / `FIELD_SECURITY_NOT_IMPORTED` when the definition could not be read (an invalid file, a manifest-only root component)                                                            | `SOLUTION_COMPONENT_INVENTORY` (with `component`) only at inventory level                       |
| `report`, `template`, `bot`, `botcomponent`, `pluginpackage` | 31, 36, —, —, — | `Reports/`, `Templates/`, `bots/`, `botcomponents/`, `pluginpackages/`                                                                                                                         | inventory                                                                                                                                                                                                                                                           | `SOLUTION_COMPONENT_INVENTORY` (with `component`)                                               |
| `maskingrule`, `attributemaskingrule`                        | —               | `maskingrules/<rule>/`, `maskingrules/<rule>/attributemaskingrules/<link>/`                                                                                                                    | behaviour: imported into the security tables ([masking rules of a Solution](dataverse-api.md#security-messages-and-field-security)); inventory with `MASKING_RULE_NOT_IMPORTED` for a rule without its expression or a link without its rule: the column reads null |

A masking rule link in a top-level `attributemaskingrules/` folder, which no export has, does not say which rule it
belongs to. It is still loaded, and `SOLUTION_MASKING_RULE_FOLDER` (warning) names the folder to move it to. Until then
its column reads null. `SOLUTION_MASKING_RULE_UNREADABLE` (error) names a link whose file names no table and column.

A connector whose compilation has a blocking diagnostic (`CONNECTOR_OPENAPI_VERSION_UNSUPPORTED`,
`CONNECTOR_OPENAPI_INVALID`, `CONNECTOR_AUTH_UNSUPPORTED`, `CONNECTOR_POLICY_UNSUPPORTED`, `CONNECTOR_SCRIPT_MISSING`,
`CONNECTOR_SCRIPT_OPERATION_UNKNOWN`, `CONNECTOR_POLICY_OPERATION_UNKNOWN`, `CONNECTOR_MEDIA_TYPE_UNSUPPORTED`) carries
it as an error, so its preflight row `connector:<name>` is `unsupported` with that code as reason. Mobile offline
profiles (component type 161, `MobileOfflineProfiles/` or `<MobileOfflineProfiles>`) are listed as inventory and
reported by `model-driven:offline/<profile>` rows, satisfied when the simulator evaluates every item's filter (see
[model-driven client API](model-driven-client-api.md)). Imported roles and profiles produce no preflight row; an unread
one is reported `unsupported` with its reason.

Codes come from the
[solutioncomponent `componenttype` choices](https://learn.microsoft.com/power-apps/developer/data-platform/reference/entities/solutioncomponent).
Components stored as rows of solution-aware tables, such as connection references, app actions, bots and plug-in
packages, have no fixed code in that list, so their `componentType` is `null`. Folder names match regardless of case. A
scan emits each inventory diagnostic once per component kind and layer. These diagnostics carry `inventory: true` and do
not block reuse of an unchanged scan.

The scan also merges each layer's records:

- One record is kept per component id, or per name when a source has no id. Customizations.xml, `.meta.xml` and `.msapp`
  describe the same canvas app.
- `Solution.xml` `RootComponents` mark records as `root: true`. A root component without a source file becomes a record
  with `sourceMissing: true`.
- `MissingDependencies` add `{ missing: true }` dependencies to the dependent record.

Mirage reads Canvas `.msapp` payloads up to 32 MiB and JSON/YAML inventory data up to 16 MiB by default.
Set [analysis.limits](../../docs/static-analysis.md#bounded-local-inventory) on the catalogue site or defaults
to change the local `archiveBytes` and `fileBytes` ceilings respectively. Raising `fileBytes` above 32 MiB
also raises the Canvas ceiling when `archiveBytes` is omitted. Programmatic callers pass `analysisLimits`
to `createSimulator` or `scanSolutionSources`. Runtime XML metadata and Solution ZIP safety limits remain in
force. These inspection settings have no effect on a hosted site's upload limits.

The Canvas parse records screens, components, data sources and formula text in `record.canvas`; the scan evaluates nothing, the
canvas runtime does ([Canvas apps](canvas-apps.md)). A ZIP layer keeps an `.msapp` entry as name and size, and inflates
it only within that limit.

**YAML source-control format.** A directory with `solutions/<name>/solution.yml` is a Dataverse Git integration or
`pac solution clone` repository
([format reference](https://learn.microsoft.com/power-platform/alm/solution-source-control-yaml-format)). The scan reads
one layer per solution, with `format: 'yaml'`, named by its `UniqueName`; each layer holds the component paths its
`solutioncomponents.yml` lists (every component folder when the file is absent). A list that cannot be read or parsed is
`SOLUTION_YAML_INVALID`: the layer gets no component, and a reload or an export is refused. `rootcomponents.yml` and
`missingdependencies.yml` feed the same root-component and missing-dependency rows as `Solution.xml`. One adapter reads
the YAML files by the XML-to-YAML element rule Learn shows for `publisher.yml` (element keys, `'@name'` attributes,
lists for repeated elements) and hands the schema parser the classic shape: table folders
(`entities/<table>/entity.yml`, `attributes/`, `entitykeys/`, `formxml/`, `savedqueries/`) become tables, columns, keys, forms and views;
`optionsets/` and `entityrelationships/` files become global choices and relationships; environment variable definitions
and values are imported. A YAML file that yields no component is `SOLUTION_YAML_COMPONENT_NOT_IMPORTED` and an
unparsable one `SOLUTION_YAML_INVALID`; a solution that loads nothing is `SOLUTION_YAML_EMPTY`. All three block strict
preflight. Modern flows (`modernflows/`), canvas apps, connectors and connection references are also in the inventory,
at the levels above. Learn does not describe the `modernflows/` file layout: Mirage runs a flow from a YAML repository
only when its files carry the workflow id and the definition.

**A component in several layers.** It is one component, and the later layer's definition is in effect. This holds for
tables and their columns, forms and views as well as for workflows and custom process actions, plug-in assemblies, types,
steps and images, custom APIs, duplicate detection rules (a rule with all its conditions), environment variables,
connection references, connectors, web resources, apps, security roles and field security profiles. Components are the
same when their ids are equal, also when a later layer renames one. Choices are merged by option value, and columns,
relationships and request parameters that only one layer has are kept. A later layer that has a workflow's definition
without its `.xaml` or `.json` file keeps the file of the earlier layer. A form that a later layer exports as changes only
(`solutionaction` in its FormXml) is [merged with the layer below it](forms-lists-parity.md#layered-forms).

**Connection references from Solutions.** Customizations.xml `<connectionreferences>` and YAML `connectionreferences/`
become `importSolutionData().connectionReferences`, as `{ logicalName, displayName, connectorId }`, where a later layer
wins. Each one seeds a `connectionreference` row with `connectionid: null`. A deployment-profile `ConnectionReferences`
entry with the same logical name binds the row: its `ConnectionId` and `ConnectorId` win. Each Solution reference
without a binding reports `SOLUTION_CONNREF_UNBOUND`.

**Source graph.** `loadOrganizationSources()` also returns `graph`, a read-only index built from the loaders' results by
`buildSourceGraph()` in `source-graph.mjs`. It holds layers, tables, environment variables, connection references,
forms, views, workflows, inventory records and, when a portal is given, its pages. `graph.resolve(kind, key)` returns
the node in effect: the node from the later selected layer wins. `graph.requirements()` lists
`{ id, kind, source, status, reason }` rows, where `status` is one of the following:

- `satisfied`
- `missing`: an unbound connection reference, an environment variable without a value or default, or a missing
  dependency that no selected layer provides
- `secret`: a Secret environment variable, resolved at run time by the secret resolver
- `placeholder`: canvas apps listed at inventory level
- `unsupported`: other inventory-level components, or an inventory record with an error diagnostic
- `disabled`: inactive workflows

`graph.summary()` counts nodes per kind and level. `graph.fingerprint` hashes node ids, layers, versions and levels,
never paths or values. The public `loadSourceGraph()` builds the same graph from Solution roots (see
[public API](../../docs/public-api.md)).
