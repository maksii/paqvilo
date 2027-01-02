# Dataverse plug-ins

Mirage imports plug-in assemblies, types, steps and images from the selected Solution sources and runs the steps in the
organization's event pipeline. **Backend operations** in `/_sim/` shows each step's table, SDK message, stage, rank,
mode and filtering attributes; **Inspect** links steps to exported metadata and explicitly mapped C# sources. Lense uses
the same inventory. Exported registrations do not prove which steps are active online, and an export is not an
inventory of native platform handlers: native logic absent from the export needs its own project model or trusted
implementation.

"As recorded natively" below marks behaviour taken from captures on a live organization (`observation` evidence, see
[execution boundaries](#execution-boundaries)); other behaviour follows Microsoft's documented contracts or is a stated
local model.

## Execution modes

Each enabled step runs one implementation. A `/_sim/` choice, a trusted pack handler or a web hook endpoint takes
precedence over the assembly's uploaded content; without content a trusted original-CLR descriptor runs it when its
`defaultMode` is `clr` or **Execute trusted original CLR assembly** is chosen in `/_sim/`; otherwise the step is a
placeholder.

| Mode            | Local behaviour                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------- |
| Placeholder     | CRUD continues; a `PLUGIN_STEP_PLACEHOLDER` diagnostic reports the skipped logic                        |
| JSON mock       | Returns a target patch, a read query/result or bulk Targets, or rejects the write                       |
| Project handler | A trusted, explicitly registered synchronous JavaScript model (`pluginSteps` by step id, `pluginTypes`) |
| Original CLR    | Runs the registered .NET type in a local CLR host                                                       |
| Disabled        | Skips the step deliberately and records the choice                                                      |

- **Uploaded content runs by default.** A step whose assembly has content (uploaded through the Web API, SOAP or the
  Plug-in Registration Tool, from a `pluginpackage`, read from a Solution export's `.dll`, or imported with
  `ImportSolution`) runs it in the CLR host, as the platform runs every registered plug-in. See [uploaded assemblies](#uploaded-assemblies-run-by-default).
- **An exported step without bytes** (a Power Pages export carries none) runs original code only through a trusted
  `pluginRuntimes` descriptor ([original assembly registration](#original-assembly-registration)). Discovery alone
  never enables a DLL; missing CLR prerequisites do not prevent mocks or disabled choices.
- **A project handler that misbehaves** fails its own write and nothing else. A thrown error, a returned promise or an
  unusable result is the plug-in fault of that write, which is rolled back. A handler that never returns is ended at
  the platform's 2-minute plug-in limit: a served runtime (`mirage dev`, `start`, `serve`) writes
  `Mirage stopped: plug-in step <name> (<id>) did not return within 120 s` to its log and exits, because a JavaScript
  loop cannot be interrupted from outside and it blocks every other request meanwhile. An error the handler throws
  later, from a timer or an unawaited promise, has no request to report it: a served runtime records
  `PROJECT_CODE_UNCAUGHT` with the file and line and keeps serving. An asynchronous `workflows` or
  `dataverseMessages` handler whose promise never settles ends its invocation with 504 `PackHandlerTimeout` after
  120 s; the runtime keeps serving, and what the handler does through its API afterwards is refused.
- **Mocks** are validated by the admin endpoint for result shape, source table and stage. An explicit mock still
  applies when the original registration needs an unavailable image or identity adapter, and diagnostics state that the
  original logic did not run. A mock never gives an unknown message or stage a pipeline. Choosing mock or disabled for
  an original plug-in launches no CLR host.
- **Use source default** in Backend operations removes a local override.
- **The record can choose the mode.** `cases` of the step's entry run the real code for some records and a model for the
  others ([cases](operations.md#choose-the-mode-of-a-step-by-record)).
- **A declarative rule that models a step** names it in `pluginSteps`, by its GUID or its [name](operations.md#name-a-plug-in-step), and is skipped while that step runs an
  implementation of its own, so switching modes never runs both ([data packs](data-packs.md#plug-ins)).
- An asynchronous step run that executes nothing (unsupported registration, placeholder without handler or mock) ends
  Canceled (`statuscode` 32) with the reason in `message`; it never reports Succeeded.

## Registration

While the Dataverse API is on, its registration rows decide which steps run; without registration writes they equal
the Solution's list. A disabled step stops running, a deleted step is removed, and a step registered through the API
takes its pipeline position (stage, then rank) like a Solution step. Mirage stores plug-in packages, assemblies, types,
steps and images with the `sdkmessage` and `sdkmessagefilter` rows they reference.

**Validation** answers with these codes, taken from native captures:

| Case                                                                                | Answer                                                                                                                                                    |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing message or handler                                                          | `0x80040200` "sdkmessageid is missing." / "plugintypeid is missing."                                                                                      |
| Fractional rank                                                                     | `0x80048d19`. Any whole rank is accepted; a negative rank runs before rank 1                                                                              |
| Unknown filter                                                                      | 404 `0x80040217` (a filter of another message is accepted)                                                                                                |
| Deployment its filter's (else message's) availability does not admit                | `0x80040203`, checked before secure configuration                                                                                                         |
| Asynchronous step outside stage 40                                                  | `0x80040203` naming the step                                                                                                                              |
| Filter that takes no custom step; a global step on `WhoAmI` or `RetrieveVersion`    | `0x80044187` naming the step and filter or message                                                                                                        |
| Unknown filtering attribute (also one with leading or trailing spaces)              | `0x8004f036`                                                                                                                                              |
| Image type the message does not support                                             | `0x8004416d`                                                                                                                                              |
| Image attribute that is not a column of the step's table                            | `0x80081119`                                                                                                                                              |
| Duplicate typename in an assembly                                                   | `0x8004417c`                                                                                                                                              |
| Type that is not one of the assembly's plug-in or workflow activity types           | `0x8004418b` "PluginType [..] not found in PluginAssembly [..]"                                                                                           |
| Deleting a plug-in type a step uses (assemblies and packages likewise)              | `0x8004f01f`; the step survives                                                                                                                           |
| Assembly without a package: isolation mode None (1) or left out on create           | 403 `0x80040256` "'<name>' is not allowed to be registered in full-trust mode, assembly must be registered in isolation."                                 |
| Assembly without a package: isolation mode External (3)                             | `0x8004417d` "The given plugin assembly source type is not supported for isolated plugin assemblies."                                                     |
| Assembly of a package: isolation mode other than sandbox                            | 403 `0x80040256` "Action failed for assembly '<identity>': No publisher is found, assembly must be registered in isolation."                              |
| Assembly content over 16 MB; source type other than database                        | `0x8004418f`; `0x8004417d`                                                                                                                                |
| Step registration without `prvCreateSdkMessageProcessingStep` and `prvReadSolution` | 403 `0x80040220` naming `prvReadSolution`; with the former, `prvReadSolution` is not needed (the lookups still need their Append and AppendTo privileges) |

Send `isolationmode` 2 when you create an assembly: without the column Dataverse refuses it, recorded on 2026-12-23 in two
runs. A later change to another mode is refused, too (recorded on 2026-12-24 in two runs): 1 with 403 `0x80040256`
"Action failed for assembly …", 3 with 400 `0x8004417d`, and `null` with 400 `0x80040203`.

A step without a stage is accepted, and so are images on SetState and SetStateDynamicEntity (`EntityMoniker`),
GrantAccess (`Target`) and DeleteMultiple (`Targets`). Asynchronous-stage, filtering-attribute and image-type
combinations the message does not allow are refused. The table's platform columns (`createdon`, `modifiedon`, `ownerid`,
`statecode`, ...) and its primary key are valid filtering and image attributes. An administrator's step whose
`impersonatinguserid` names a missing systemuser is accepted and keeps the unresolved id. Secure configuration on a
non-server step, the impersonation privilege, required-column and web hook step checks and the custom API step policies
are local models.

**Packages.** A `pluginpackage`'s content is read as a NuGet package: each `lib/` assembly that declares an `IPlugin`
type becomes a package-owned `pluginassembly` (source type 4, sandbox isolation, public key token `null` when unsigned)
with a `plugintype` per plug-in type (workflow activities are not package types). A second package duplicating a
registered assembly is a duplicate key (`0x80040265`); deleting a package-owned assembly answers `0x80081117`; deleting
the package while a step uses one of its types answers `0x8004f01f`, otherwise its assemblies and types go with it. New
content drops types it no longer declares, and an update that would drop a type in use is refused (`0x8004418b`). A type
posted directly onto a package-owned assembly is accepted whatever its name and kept until the next content update.

**The plug-in type of a Solution step** is the one with its `PluginTypeId`. When no selected Solution has that id, the
step's type name decides. The name can be assembly-qualified on either side; the assembly must be the same, and its
version decides only between assemblies of one name. If several registered types can still be meant, Mirage selects none
and reports `PLUGIN_STEP_TYPE_AMBIGUOUS` with the candidates.

**Solution steps.** An imported step has no secure configuration: its plug-in is constructed with secure `null` and its
unsecure configuration (a trusted descriptor may supply local secure text). At source bootstrap Mirage reads the `.dll`
an exported assembly names (`FileName`, `PluginAssemblies/<name>-<id>/<name>.dll`, directory or ZIP), checks name and
version, and reports `PLUGIN_ASSEMBLY_CONTENT_MISSING` or `PLUGIN_ASSEMBLY_CONTENT_INVALID` otherwise. A step whose
registered type the file does not define is unsupported (`PLUGIN_TYPE_NOT_IN_ASSEMBLY`). Assembly content is inspected
as bounded PE/CLI data for identity and declared types; it executes only when an enabled step of one of its types runs.
Offline Only registrations stay in the inventory and never run. `ImportSolution` reads the zip in the same way and adds
the same rows.

When the committed `.dll` is older than the sources, set `pluginAssemblyBuilds` (catalogue `mirage` section or project
file, relative to that file) to the folder of your local builds, trusted like data packs. A file
`<registered assembly name>.dll` there whose name, version and public key token (when the registration names one) match
the registration replaces the exported bytes for type checks, preflight and `clr` runs, also when the export has no
`.dll`; Mirage reports `PLUGIN_ASSEMBLY_CONTENT_LOCAL_BUILD` with its SHA-256 and the registered types it adds. A
mismatched or unreadable build is `PLUGIN_ASSEMBLY_BUILD_INVALID` and the exported file is used. A registered assembly
without a file there is `PLUGIN_ASSEMBLY_BUILD_MISSING`, one warning each, and also keeps the exported file. When the
folder itself does not exist, the bootstrap report and preflight give one `PLUGIN_ASSEMBLY_BUILDS_UNAVAILABLE` warning
instead. Builds are read at source import: restart or reload after rebuilding. Put any build output there yourself, or
let [`mirage plugins build`](#build-the-assemblies) do it.

To check for outdated builds at import or reload, set `pluginAssemblySources` to a single folder or a non-empty list.
String paths resolve from the catalogue or project that declares them. In a catalogue, use
`{ sourceRoot: <relative path> }` to follow the selected checkout. For example, a shared build can include
a fixed folder and two repositories beside the portal checkout.

```yaml
pluginAssemblyBuilds: ./build/plugins
pluginAssemblySources:
  - ./shared/Plugins
  - { sourceRoot: ../SolutionA/src }
  - { sourceRoot: ../SolutionB/src }
```

The active `sourceRoot` follows a personal catalogue override, `PAQVILO_REPO` or its alias `PAQVILO_SOURCE_ROOT`,
and `--repo` in increasing priority. With a [source profile](../../docs/configuration.md#paths-trust-and-precedence),
folders inside a selected repository follow its worktree. If multiple components select the same repository,
the plug-in selection wins, followed by Solutions and then the portal. Other relative entries keep their path
from the selected portal checkout, falling back to Solutions and then plug-ins for profiles without a portal.
This lets parallel checkouts keep the same sibling layout. Source entries do not select trusted DLLs.
An inherited catalogue setting retains its catalogue anchors. In a standalone project file itself, both forms
resolve relative to the project folder.

Mirage maps sources to assemblies by project. It takes the `.csproj` files in the listed folders whose `AssemblyName`
(default: the file name) is the registered assembly, and follows their `ProjectReference` entries, also outside the
listed folders. The `.cs` files in those project folders, linked `Compile` files and imported `.projitems` folders belong
to the assembly. A nested folder with its own project belongs to that project. So an edited plug-in project warns for its
own DLL, and an edited shared project for every DLL that references it.

Mirage does not run MSBuild. It reads the project, the nearest `Directory.Build.props` and `Directory.Build.targets`, and
the files they import. It applies `Compile` items with `Include`, `Exclude` and `Remove`, `EnableDefaultItems`,
`EnableDefaultCompileItems`, `DefaultItemExcludes`, properties those files set, and conditions those files decide
(`==`, `!=`, `Exists`). A value that only a build knows, such as `$(Configuration)`, a `Choose`, a `Target` or an import
that cannot be read, leaves the affected files undecided. A newer undecided file gives the information
`PLUGIN_ASSEMBLY_BUILD_UNCERTAIN`, never the stale warning. Mirage assumes that a `Directory.Build.*` file applies as in
an SDK project; property values from the command line, the environment and NuGet packages are not known.

Without a matching project, or when a reference uses a property that these files do not set or names a missing project,
Mirage compares that DLL with every listed folder. This can warn about a file of another project; list narrower folders
or `exclude` some.

Use the object form to leave folders out or to compare content:

```yaml
pluginAssemblySources:
  folders:
    - ./shared/Plugins
    - { sourceRoot: ../SolutionA/src }
  exclude: { sourceRoot: ../SolutionA/src/Samples }
  compare: content
```

`folders` and `exclude` accept the same paths as the short form. Without `compare`, Mirage compares the content of a
project whose build has a matching portable PDB, and the timestamps of any other. `compare: time` always warns when a
source is newer than the DLL. The comparison by content takes the hash of each source from the portable PDB of the build,
embedded or beside the DLL. It also finds a newer DLL that was built from another checkout, and a source that was removed since. A new
timestamp or other line endings alone do not warn. For a referenced project, put its DLL and PDB in the builds folder too.
Mirage compares timestamps for a source the PDB does not name. Without a matching portable PDB or project it does so for
the whole project. State `compare: content` to be warned about that (`PLUGIN_ASSEMBLY_SOURCE_HASHES_UNAVAILABLE`).

An affected DLL gets one `PLUGIN_ASSEMBLY_BUILD_STALE` warning. The bootstrap report and
[preflight](capabilities-and-preflight.md) name the source and DLL; preflight's exit code changes only with `--strict`,
`--fail-on warning` or a scenario that needs a step of that assembly. The JSON
diagnostics include `sourceRoot`, `sourceFile`, `file` (the DLL), `reason` (`newer`, `changed` or `removed`) and `project`
when one matched. Run
[`paqvilo mirage plugins build`](#build-the-assemblies) and reload Mirage to refresh the check. Until then Mirage keeps
the current DLL active: a start, a reload and this check never build.

This check and [`plugins check`](#build-the-assemblies) leave out the same folders, as MSBuild's default patterns do: the
project's own `bin` and `obj` (or `BaseOutputPath` and `BaseIntermediateOutputPath`) and every folder that starts with a
dot, unless a `Compile` item names files there. An edit in a nested `Bin` folder warns. In a
listed folder without a project, every `bin` and `obj` is left out. This check also skips links and
`node_modules`, because it runs at every start. A read failure or more than 100,000
entries in a folder tree produces `PLUGIN_ASSEMBLY_SOURCES_UNAVAILABLE` for that root. The other roots are still
checked.

Selecting `plugins` in a [source profile](../../docs/configuration.md) makes the local build mandatory. Mirage uses the
same trusted `pluginAssemblyBuilds` location in the chosen worktree. Supply a compatible DLL for **each** assembly
registered by the selected Solution layers. Mirage checks the identity and looks for each registered type as a plug-in
or workflow activity in the DLL metadata. It cannot verify a base class defined only in another assembly. An absent,
incompatible or out-of-worktree build stops startup. A failed reload keeps the last accepted build.

The bootstrap report lists the imported files, versions and SHA-256 hashes. [Build](#build-the-assemblies) and restart or
reload to pick up new bytes. A branch change applies on the next launch. Paqvilo compiles C# only when you run that
command, and never replaces code on a live server. The `observed.pluginSources` mapping only opens source files for debugging. Runtime mode still determines
whether a step executes.

### Build the assemblies

`paqvilo mirage plugins build` compiles the registered assemblies from `pluginAssemblySources` into
`pluginAssemblyBuilds`. It needs both settings and an installed .NET SDK.

```sh
npx --no-install paqvilo mirage plugins build --config ./paqvilo.config.yml --site portal
npx --no-install paqvilo mirage plugins build --project ./mirage.project.yml --assembly Sample.Plugins --force
npx --no-install paqvilo mirage plugins check --config ./paqvilo.config.yml --site portal --json
```

A script of your project calls [`buildPlugins`](../../docs/public-api.md#plug-in-builds) of `paqvilo/mirage` instead
of starting the command.

To build before each start, make it a [start command](../../docs/configuration.md#start-commands-and-limits):

```yaml
mirage:
  pluginAssemblyBuilds: ./build/plugins
  pluginAssemblySources: ./plugins/src
  preStart:
    - [npx, --no-install, paqvilo, mirage, plugins, build, --config, ./paqvilo.config.yml, --site, portal]
```

The command finds unchanged assemblies itself, so it needs no `inputs` and `outputs` there.
A standalone project can use the same command without a portal export when the catalogue site lists its
`mirage.solutionRoots`. Otherwise, discovering the Solutions requires the portal checkout.

It is trusted code: MSBuild runs the targets of your projects and restores their NuGet packages from your configured
sources. The command takes the project whose assembly name is the registered one, and reports one line per assembly:

| Status       | Meaning                                                                                             |
| ------------ | --------------------------------------------------------------------------------------------------- |
| `built`      | Compiled now. The report has the SHA-256 of the DLL                                                 |
| `current`    | Nothing changed since the last build, so it was not compiled                                        |
| `stale`      | `check` only: `build` would compile it                                                              |
| `failed`     | The report has the build output. The last good DLL stays in place                                   |
| `no-project` | No project in the sources has this assembly name. An error only when `--assembly` asks for the name |

The exit code is 1 when an assembly failed or, for `check`, is stale.

- **Up to date** is decided by content, not by timestamps, which a checkout, a branch change or a copy rewrites. The hash
  covers every file in the folders of the project and its referenced projects, imported and linked files, key files and
  referenced DLLs, the `Directory.*`, `global.json`, `nuget.config` and `.editorconfig` files above, the
  configuration, the DLL itself and the files copied with it. As in MSBuild's
  [default patterns](https://learn.microsoft.com/dotnet/core/project-sdk/overview#default-includes-and-excludes), the
  project's own `bin` and `obj` (or `BaseOutputPath` and `BaseIntermediateOutputPath`) and folders that start with a dot
  do not count, unless a pattern of the project names their files. A nested `Bin` folder counts.
- An edit of these files is found, and so is another version of the .NET SDK. A file that has no effect can cause an extra
  build. When the project names an input that only a build can resolve, or a linked folder, the assembly is always built.
- **The registration** is compared each time. When the Solutions register another version, culture or public key token,
  the build is out of date, and a build fails until the project has that identity. A registered type that the DLL does not
  define is the finding `PLUGIN_TYPE_NOT_IN_ASSEMBLY`: another build of the same sources would not add it.
- **Not found**: a new version of a NuGet package that the project takes with a floating version (`1.*`), files that a
  custom MSBuild target reads without an item, and links inside `node_modules`. Use `--force` then: it builds everything.
- **Two commands at once** are safe: the second waits for the first, then finds the assemblies up to date.
- Intermediate files stay out of your checkout. Records and work files are in `.paqvilo/` of the builds folder, so keep
  that folder out of Git.
- A DLL is only put in place when its name, version, culture and public key token match the registration. Its PDB and the DLLs of
  referenced projects are copied with it.
- `--configuration` selects the build configuration (default `Release`). Use `Debug` for the debug loop below.
- **Older projects** (not SDK style, `packages.config`, .NET Framework) build without Visual Studio: the reference
  assemblies and the packages come from NuGet. No `nuget restore` is needed first.
  - A project can name files of its `packages` folder in an import, an analyzer, a build event or the
    `EnsureNuGetPackageBuildImports` target. When that folder is missing, the command builds a copy of the inputs, with
    the packages in place, in `.paqvilo/` of the builds folder. Your checkout stays as it is. Messages and the PDB name
    your own files.
  - `$(SolutionDir)` is the nearest folder above the project with a solution file.
  - An import from a missing package without an `Exists` condition cannot be read before the build, so such an assembly
    is built every time.
  - A failed build ends with what to do when the project needs something that the .NET SDK or this computer does not
    have: a missing key file or DLL, a package that `packages.config` does not list, a COM reference, a Visual Studio
    import, or a build event that calls a Windows program on another system.

**Message catalogue.** Standard SDK messages keep their native `sdkmessageid`, availability, private, auto-transaction
and workflow flags and `none` filter: the request messages of the official SDK assemblies plus the data, bulk, retention
and archive messages, and the queue, e-mail, recurrence, sharing and Replicate messages. Their ids, flags and
`categoryname` were read online on 2026-12-23, in two runs. Only the private messages InviteUser, PromoteToAdmin and
SetDevErrors get a local id. Their ids are outside the purpose of a local development tool and not recorded. Web API
actions whose message has another name (AddMembersTeam is AddMembers, SetParentTeam and SetParentSystemUser are
SetParent, AddPrivilegesRole is AddPrivileges, RemovePrivilegeRole is RemovePrivilege, ReplacePrivilegesRole is
ReplacePrivileges, ...) seed no message: a step registers on the message, and a step that names the action is reported
as unsupported with the name to use. A saved state moves its steps from a local id to the recorded one at the next
start. Other Web API operation names seed a message with a local id. Messages a Microsoft solution installs come from
the exported Solution or the project's `observed.sdkMessages`. A custom API created, renamed, rebound or deleted at
runtime gets, replaces or loses its `sdkmessage` row and filter at once.

**Filters per table.**

- Custom tables: the data, state, retention and archive messages (`IsValidStateTransition` takes no custom step),
  `DeleteMultiple` and the legacy bulk messages, plus Assign and the sharing messages when user- or team-owned.
- Recorded native sets: `account` (26 filters, all allow steps), `transactioncurrency` (8; refuses Retrieve and
  RetrieveMultiple steps; its Create, Update and Delete run every stage), `team` (12; AddMembers and RemoveMembers allow
  steps), `task` (17; Handle and Route allow steps), `systemuser` (18; only Create, Delete, Update, SetState and
  SetStateDynamicEntity allow steps), `contact` (the 17 platform filters of its 20).
- Other standard tables reuse the custom-table template (`lead` and `incident` add Merge), which may differ from native.
- N:N intersect tables take custom steps on RetrieveMultiple only. Elastic tables have data, bulk, Upsert,
  change-tracking, retention and archive filters. Virtual tables have data filters plus `OnExternalCreated`,
  `OnExternalUpdated` and `OnExternalDeleted`, whose steps must be asynchronous PostOperation (mode 1, stage 40;
  otherwise `0x80090303`); notifications publish the supplied snapshot and schedule the asynchronous pipeline without
  touching provider-owned rows.
- `none` filters: Associate, Disassociate, Execute, PublishAll and the other export, import and publish messages allow
  steps; Upsert, UpsertMultiple, Merge, RetrieveEntityChanges, WhoAmI, RetrieveVersion, ExecuteMultiple,
  ExecuteTransaction and most other request messages do not. A step with no filter is accepted on any existing message
  except WhoAmI and RetrieveVersion.
- `observed.sdkMessages[messageGuid]` may carry `availability` and `filterAvailability` (table to 0 server, 1 client,
  2 both); a proven server-only filter refuses Client and Both steps with `0x80040203`. Synthetic defaults are not
  evidence for this guard.

`GetPluginCertificateInfo` reads embedded PE Authenticode or NuGet `.signature.p7s` certificate metadata (names, SHA-1
fingerprint, self-signature result, DER) identified by the CMS signer's issuer and serial. It does not validate
signatures or establish trust; unsigned content has empty facts.

### Plug-in steps of an import

The file of a solution holds no state of a step. As recorded, `PublishWorkflows` true of an import enables every step of the
file, and false disables it, also a step that is already there. Not modelled: a managed import again over steps that were
changed by hand, which Dataverse keeps without `OverwriteUnmanagedCustomizations`, and the refusal of an assembly that lacks
a plug-in type that the organization has for it.

## Pipeline

Local Create, Update and Delete run synchronous stages 10 (PreValidation), 20 (PreOperation) and 40 (PostOperation) in
stage, rank, then step id order. At equal rank a single-record request runs its own message's steps before its paired
multiple message's, and a bulk request the reverse; ties between steps of the same message use step id, which may
differ from native. Stage 30 is the main operation, not a general extensibility stage.

- **Filtering.** Update filtering uses the columns present in the Target before each step (unchanged authored values,
  columns added by earlier steps, and the implicit primary key); it tests presence, not value changes. A Create step
  with filtering attributes fires only when the Target carries one of them. A value, `null` and an empty text count alike.
  From stage 20 on, every Target carries the primary key, `statecode`, `statuscode`, `ownerid` and `createdon`, so a step
  filtered on one of these runs for every Create, also for each row of `CreateMultiple` and as an asynchronous step
  (recorded 2026-12-24, two runs). Not recorded: such a filter on a stage 10 step, which Mirage runs only when the request
  names the column, and filters on other columns that the platform fills.
- **Unanswered fields of an insert form.** For a basic form and a multistep insert step on the standard data model, the
  Create Target has every shown choice, whole number, date and lookup without an answer as `null`, also a radio list that
  posts nothing. A shown single line of text is an empty text at stage 10 and `null` from stage 20; the row stores `null`
  (recorded 2027-01-01, two runs each). A column on another tab of the model form is absent. Every two-option column of
  the table is in the Target of every Create with its default, on the form or not. Not recorded: other column kinds,
  hidden and read-only fields and the enhanced data model, where the Target has the columns that the browser posts.
- **Changed fields of a multistep edit step.** The Update Target has only the columns whose posted value is not the one of
  the row at that moment, whatever the page showed: no unchanged text, whole number, date, choice, two-option or lookup
  column, and no unanswered one. Next without a change still sends the Update, without a column. An emptied column is
  `null`, an emptied single line of text an empty text at every stage; the row stores `null` (recorded 2027-01-01 and 02
  on both data models, two runs each). Not recorded: other column kinds, hidden and read-only fields and an insert step
  that the visitor returns to. They stay in the Target as posted, except a set lookup or line of text that did not change,
  which also holds for a basic form.
- **Order of checks on Create.** The table-level grant gate precedes all handlers; then stages 10 and 20, declarative
  rules and their effects, the portal row-scope check (after stage 20, so local rules can establish a relationship
  first), then stage 40. A row scope that is not met there while a synchronous stage 40 step (pack handler or CLR) runs
  on that Create is checked after stage 40 instead, so the step's SDK writes in the transaction, such as the membership
  row of a Parent-scope grant, count; its denial rolls them back with the row (a hosted site created such a row through
  the Web API). The new row's own Append/AppendTo grant for the lookups the request binds then follows too; the related
  record's grant is still checked before stage 40. A row-scope denial also revokes the request's independent PreValidation SDK writes. Scoped
  denials report permission name, scope and relationship. On Create and Update the Append/AppendTo check covers the
  lookups the request sends: a lookup that only a server-side step sets or changes is not checked against the
  visitor's table permissions, as natively (observed for Create and Update: the portal checks the request
  before Dataverse runs the pipeline; the same lookup sent by the client is refused with 403 `90040106`).
  This is about table permissions in a portal. The next two points are about the Dataverse Web API.
- **Column security of a step's columns.** A secured column that a stage 10 or 20 step adds to the Target, or sets to null
  there, is checked after stage 20, as if the caller had sent it. Without the update permission a `PATCH` answers 403
  `0x8004f507` and writes nothing. Without the create permission a `POST` answers 403 `0x8004f502`. In `CreateMultiple` and
  `UpdateMultiple` one such row fails the whole request (recorded 2026-12-24, two runs). The caller of the request counts,
  not the user that the step is registered to run as (recorded, two runs). To write such a column for every caller, use the
  system service (`CreateOrganizationService(null)`). In a portal with enhanced authorization Mirage checks only the
  lookups that a step adds. That is not recorded. A column the caller sends is checked before the steps run, also when a
  step removes it.
- **Append and AppendTo for a step's lookups.** A lookup that a stage 10 step adds to a Web API `POST` needs AppendTo on the
  table of the looked-up row and Append on the written table, as if the caller had sent it. Without them the answer is 403
  `0x80040220`, and the row is not written. A lookup that a stage 20 step adds needs neither, on create and on update
  (recorded 2026-12-24, two runs). Not recorded: a stage 10 step on an update or an upsert, a step that replaces a lookup
  the caller sent, stage 40, bulk requests, rows created inside another row, SOAP, and a step that changes the owner.
  Mirage asks for both rights in a bulk request, after stage 10 and after stage 20, and for neither in the other cases.
- **Transactions.** Top-level PreValidation runs outside the transaction (`IsInTransaction` false), and its SDK writes
  commit independently and survive a later rejection. Nested PreValidation and stages 20 and 40 join the caller's
  transaction. A caught fault of a failed SDK call inside a synchronous plug-in cannot make the enclosing transaction
  commit (`0x8009000c`), a refused Create included. The transaction stays usable after a missing row, an unknown column,
  a refused Update or Delete, and a local limitation (501, delivered as `NotSupportedException`).
- **Depth.** JavaScript handlers, CLR steps and classic workflow runs share one `Depth` counter. The cap is 12, as recorded natively for
  synchronous and asynchronous chains, and 16 inside the job of a background classic workflow, its synchronous steps
  included: a plug-in runs at that Depth, and its next request fails with 400 `0x80044182` ("This workflow job was canceled
  because the workflow that started it included an infinite loop. ...", `LocalPluginDepth` for local callers) and the
  synchronous chain rolls back.
- **Timeout.** A CLR invocation's deadline (`timeoutMs`, default and maximum 120 seconds, the native 2-minute limit)
  starts when its host is ready to run plug-ins and includes its nested SDK calls and their plug-ins. Past it the step
  fails with 400 `0x80040224` and a `System.TimeoutException` message naming the type (`LocalPluginTimeout`), as recorded
  natively. A host that ends before it is ready answers 503 `LocalPluginHostUnavailable` with the reason it wrote.
  A missing worker file, a worker exception or a launcher failure also returns 503 immediately. The local error
  retains the original message and stack. If the worker exits without reporting a result or error, the fault gives
  its exit code. This applies to pooled and fresh hosts for synchronous and asynchronous calls.
- **Faults.** An ordinary exception from `IPlugin.Execute` or a JavaScript step-id handler answers 400 `0x80040224` with
  its message. An `InvalidPluginExecutionException` answers `0x80040265` whatever code it authors. Its authored
  `errorCode`, or the SDK's default HRESULT `0x80131500`, is sent as the signed
  `Microsoft.PowerApps.CDS.ErrorDetails.SubErrorCode` annotation (`-2146233088` by default), and its `OperationStatus`
  as the `Microsoft.PowerApps.CDS.ErrorDetails.OperationStatus` value (`0`, Failed, unless authored; `Canceled` is
  `1`), for JavaScript handlers and CLR steps alike; the annotations appear when `Prefer` asks for them. An ordinary
  exception carries neither. A step-id handler declares the fault by throwing
  `{ pluginFault: 'InvalidPluginExecutionException', message, errorCode? }`; a plug-in type handler's exception is
  always that fault. The portal Web API wraps these faults in its own envelope.
- **Answer of a step that throws.** Recorded for a synchronous Create step over the Web API and SOAP (2026-12-24, two
  runs):

  | The step                                                              | Status and code                    | `ErrorDetails`                                               |
  | --------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------ |
  | lets out any other exception                                          | 400 `0x80040224`                   | none                                                         |
  | throws `InvalidPluginExecutionException`                              | 400 `0x80040265`                   | `OperationStatus`, `SubErrorCode`, `Plugin.*`                |
  | throws it with `PluginHttpStatusCode.Conflict`                        | 409 `0x80048d08`                   | the same                                                     |
  | lets out the fault of a `Retrieve` that finds no row                  | 404 `0x80040217`, the fault's text | `ApiException*`, with the Depth of the `Retrieve`            |
  | creates a row in a custom API, and a step of that row's Create throws | as the inner exception             | those of the inner exception, `Plugin.*` with the inner type |

  SOAP answers 500 with the same code and details. `TraceText` names the plug-in and the step that ran, with the name of
  the assembly, not the namespace of the type: `[<assembly>: <type>]`, then `[<step id>: <step name>]`. For a nested
  fault it names the outer one. The lines that the plug-in traced follow; without one, nothing follows.

  Update and Delete steps answer in the same way. This is not recorded. Also not recorded, and answered as an
  `InvalidPluginExecutionException` without a status: another `PluginHttpStatusCode`, one of an asynchronous step, of a
  custom API's own plug-in, and one that a portal request or a calling plug-in meets. A JavaScript handler has no status
  to give, and passes a fault of its own service calls on without a trace text.

- **Update rebase.** After PreOperation, Update re-reads the row and patches the latest saved values with the current
  Target and staged defaults: a field changed by a nested SDK write survives unless the Target names it.
- **Retrieve** reads after PreValidation and PreOperation; a ColumnSet change affects the returned attributes, and
  replacing the same-table Target selects another record while `PrimaryEntityId` keeps the requested id. Web API single
  and property reads use Retrieve, collection reads RetrieveMultiple; TDS bypasses both.
- **Read writes.** A Retrieve or RetrieveMultiple step may write through the SDK. A portal or Web API read whose steps
  run gets a read-operation boundary: the read is not transacted, its steps' SDK writes commit in their own transaction
  queued behind any open one (the step sees its own writes; others see them after commit), and they stay when the read
  later faults (recorded 2026-12-24, two runs, for stage 40 of RetrieveMultiple). A direct synchronous read without that
  boundary rejects original SDK writes.
- Operation flags, identities, parents, rollback boundaries and event chains belong to the active operation across
  asynchronous waits; an independent request cannot inherit them.

### Messages

| Message                                                                                                  | Local pipeline                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create, Update, Delete                                                                                   | Stages 10/20/40 and asynchronous steps. Each also runs its CreateMultiple, UpdateMultiple or DeleteMultiple steps inside its own pipeline (see [bulk](#bulk-messages)).                                                                                                                                                                                                                                                                                                                                           |
| Retrieve, RetrieveMultiple                                                                               | Stages 10/20/40 with typed query and result; asynchronous Retrieve steps run once after the read, also when a synchronous PostOperation step faults it.                                                                                                                                                                                                                                                                                                                                                           |
| Associate, Disassociate                                                                                  | One association pipeline for Web API `$ref`, SDK and portal `/_api` `$ref`: appendTo/append checks, record hooks per related row, stages 10/20/40 around the relationship write. A Web API N:N association first reads its intersect row.                                                                                                                                                                                                                                                                         |
| Assign, SetState, GrantAccess, ModifyAccess, RevokeAccess                                                | Own pipeline and main operation from SDK and SOAP; the sharing messages also from their Web API actions. SetState runs as SetStateDynamicEntity. Assign and SetState update the row through the Update pipeline (no Update PreValidation, ConcurrencyBehavior or nested SetStateDynamicEntity); Assign's Update runs as SYSTEM.                                                                                                                                                                                   |
| RetrievePrincipalAccess, RetrieveSharedPrincipalsAndAccess                                               | Own pipeline with outputs (`AccessRights`, `PrincipalAccesses`); `IsAutoTransact` false; a team holding only a share reports the shared rights.                                                                                                                                                                                                                                                                                                                                                                   |
| Update that sets `statecode`                                                                             | Runs SetStateDynamicEntity inside its main operation, one level deeper (a local model).                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Upsert, UpsertMultiple, SetState steps                                                                   | Accepted. Upsert and UpsertMultiple steps run for [elastic tables only](#steps-on-upsert), SetState steps never. SDK Upsert reads the record (by id or by `KeyAttributes` of a declared alternate key) and runs Create or Update; a target with [both an `Id` and a key](dataverse-api.md#soap-organization-service) answers as over SOAP. On an elastic table it runs the steps on Upsert. UpsertMultiple runs CreateMultiple for new records, then UpdateMultiple, inside its UpsertMultiple/30 main operation. |
| Web API PATCH without `If-Match`                                                                         | Runs inside an Upsert main operation: a RetrieveMultiple existence check (QueryExpression on the key, no columns, TopCount 2), then Create or Update. A Create that a step of the Update issues has the Upsert as its parent, from stages 10, 20 and 40 (recorded 2026-12-24, two runs). `If-Match: *` and ETag requests skip the Upsert frame; If-Match on a missing row answers 404 `0x80040217` before any pipeline.                                                                                           |
| Merge                                                                                                    | SDK and Web API Merge on a mergeable table run the Merge pipeline around its Updates in one transaction: the subordinate is deactivated, then marked merged, and the target is written only when it gains values. On a table without a Merge filter SDK Merge fails with `0x80040800`.                                                                                                                                                                                                                            |
| DeleteMultiple (elastic table)                                                                           | The bulk step once and the Delete steps of each row in every stage ([elastic tables](#bulk-messages-of-an-elastic-table)).                                                                                                                                                                                                                                                                                                                                                                                        |
| DeleteMultiple (standard table)                                                                          | PreValidation of the bulk step and of each target's Delete, then 405 `0x8004023b`.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Create or Update writing money                                                                           | Runs `RetrieveExchangeRate` at internal stage 25 as SYSTEM (PreOperation, PostOperation and asynchronous steps, never PreValidation), between the Create's PreOperation and main operation. A CreateMultiple runs it once for each currency of its rows. Currency-only writes run none.                                                                                                                                                                                                                           |
| Custom APIs, custom process actions                                                                      | Stages 10/20/40 around the main operation, subject to the API's processing-step policy (None, Async Only, Sync and Async).                                                                                                                                                                                                                                                                                                                                                                                        |
| Other Web API actions and functions (and SOAP requests relayed to them)                                  | A generic pipeline: the Target row (else bound table, else `none`) as primary entity, inputs converted without parameter metadata (GUID text as Guid, typed objects as EntityReference or Entity), response properties as outputs. A local model. PublishXml and PublishAllXml (Web API and SDK) run the steps registered on their sdkmessages, `Publish` and `PublishAll`.                                                                                                                                       |
| SOAP WhoAmI, RetrieveVersion, RetrieveCurrentOrganization, ExecuteMultiple, ExecuteTransaction, metadata | No pipeline. An enabled step on them (an unfiltered step, or one from a Solution) stops the request before any effect with `LocalPluginUnsupported`, a SOAP fault naming the step.                                                                                                                                                                                                                                                                                                                                |

SOAP Assign and SetState commit as one request transaction that queues their own and the delegated Update's
asynchronous steps. Between the two subordinate Updates of a Merge, the platform's internal stage-50 step reads the
subordinate's open action cards and the subordinate as SYSTEM, one level below the Merge. A bound operation addressed by
an alternate key binds its row and keeps the key in the Target.

### Steps on Upsert

An upsert of a standard table runs the steps of Create or Update, with their images. An Update step in stage 20 has the
old values in its pre-image; in stage 40 the pre-image has the old values and the post-image the new ones. A Create step
has a post-image in stage 40 only. This was recorded on 2026-12-23 in two runs, for a Web API PATCH and an SDK `Upsert`,
each by id and by key.

A standard table has no filter for `Upsert` or `UpsertMultiple`. Dataverse accepts a step without a filter, and an image
on it answers 400 `0x80044189`. Such a step never runs for an upsert of a standard table: register it on Create and
Update. `PLUGIN_STEP_UPSERT_NOT_RUN` (warning) names an exported step without a filter in `inspect` and the bootstrap
report.

An elastic table has a filter for both messages. An upsert of its rows runs only the steps on `Upsert` and
`UpsertMultiple`, with or without a filter, for a new and for an existing row. No Create, Update, CreateMultiple or
UpdateMultiple step runs. As recorded:

| Request                                     | Steps in stages 10, 20 and 40, then the asynchronous ones | Outputs in stage 40 and asynchronous                                             |
| ------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------- |
| PATCH, and an `Upsert` that a plug-in sends | `Upsert`, then `UpsertMultiple`                           | Both: `RecordCreated`, `Target` (EntityReference), `id` and `x-ms-session-token` |
| Action `UpsertMultiple`                     | `UpsertMultiple` once, then `Upsert` once for each row    | `UpsertMultiple`: `Results` (`UpsertResponse[]`). `Upsert`: none                 |

- `Upsert` steps read `Target`, `UpsertMultiple` steps read `Targets`.
- A step for a Web API request has depth 1 and runs in no transaction.
- A step for an `UpsertRequest` of a plug-in has depth 2 and `FromSandbox` in its inputs. Its parent is the custom API or
  the step that sent the request. The synchronous steps run in the transaction of that plug-in, the asynchronous ones in
  none. The plug-in reads `RecordCreated`: true for a new row, false for an existing one.
- The [bulk messages of an elastic table](#bulk-messages-of-an-elastic-table) say what `UpsertMultiple` does with a row
  named twice and with a step that fails.
- A POST, and a PATCH with `If-Match: *`, run the steps of Create and Update (recorded in one run).

Not recorded, because it is outside the purpose of a local development tool:

- Whether an **asynchronous** step without a filter runs. Dataverse would have written a system job for every upsert of
  the organization during the recording, also those of other apps. Mirage runs it like the synchronous ones.
- What a step may change. In Mirage, changes in stages 10 and 20 reach the row.

### Bulk messages

- **Single origin.** A single Create, Update or Delete runs its multiple-message steps in its own pipeline: each sees
  the single message's context under its own `MessageName`, with the Target as a one-record `Targets` collection
  (EntityCollection named after the table, TotalRecordCount 0, MinActiveRowVersion null; for Delete an
  EntityReferenceCollection). It shares PrimaryEntityId, request ids, depth, ParentContext, SharedVariables,
  OutputParameters and Target edits; its Targets edits reach the Target. Queued multiple-message steps run as jobs of
  the same event; a queued DeleteMultiple job has an empty PrimaryEntityId. The wrapper's PrimaryEntityId starts empty
  and is set by executed scalar steps in rank order.
- **Bulk origin.** HTTP and SDK CreateMultiple/UpdateMultiple run the bulk ranks, then all single ranks for target A
  before target B in each stage; each record's single steps see the bulk message's context of that stage as
  `ParentContext` and the bulk request's ids. Targets are
  typed (TotalRecordCount 0 at PreValidation, -1 and MinActiveRowVersion `"-1"` afterwards), each target has its own
  Context4 image set, and a delegated record runs only its own message's steps. UpdateMultiple keeps duplicate entries:
  one UpdateMultiple step runs, and the single Update steps run for each entry. The columns of the entries are merged, and
  the first value of a column stays. `statecode` and `statuscode` of a repeated row follow these steps in order:

  1. When an entry holds `statuscode` without `statecode`, the first `statuscode` of all entries must fit the stored state.
     Otherwise the request answers 400 `0x80048408` "2 is not a valid status code for state code `<table>`State.Active on
     `<table>` with Id `<id>`."
  2. When the last entry holds `statecode`, an earlier entry must hold one too. Otherwise the request answers 400
     `0x80048408` "-1 is not a valid state code on `<table>` with Id `<id>`." With an earlier one, the state and reason of
     the last entry apply.
  3. When the last entry holds no `statecode`, the state stays as it is, without an error. The first `statuscode` is written
     when an entry holds it alone, otherwise it is ignored too.

  | Two entries for one active row                         | Result                                            |
  | ------------------------------------------------------ | ------------------------------------------------- |
  | `{statecode: 1}`, `{x_name}`                           | 204, the name is written, the row stays active    |
  | `{x_name}`, `{statecode: 1}`                           | 400, -1 is not a valid state code                 |
  | `{statecode: 1}`, `{statuscode: 2}`, in either order   | 400, 2 is not a valid status code                 |
  | `{statecode: 1}`, `{statuscode: 3}` (an active reason) | 204, the row stays active with reason 3           |
  | `{statuscode: 3}`, `{statecode: 1}`                    | 400, -1 is not a valid state code                 |
  | `{statecode: 1, statuscode: 2}`, `{statuscode: 1}`     | 400, 2 is not a valid status code                 |
  | both columns in both entries                           | 204, the state and reason of the last entry apply |

  Entries for different rows do not affect each other: each row gets its own columns in any order, and a `statuscode`
  alone is checked against the stored state of its own row, whatever state another entry sets. The metadata of
  `statuscode` names the state of each reason, added ones included. A refused request writes nothing: every row keeps
  its values, `modifiedon` and row version. This was recorded on the Web API, the last line of the table also through
  `IOrganizationService`; SOAP runs the same message. Every Update step sees the columns of its own entry in Target,
  also a state that is not applied. Not recorded, because it is outside the purpose of a local development tool: a
  `statuscode` alone before an entry without state columns, and two different reasons that both fit. Mirage follows the
  steps above there.

  UpsertMultiple merges the columns of an existing row named twice, and a new row named twice answers 412 `0x80040237`
  "A record with matching key values already exists." with nothing written (both recorded). For the same column twice, and
  for a state, it follows UpdateMultiple. The diagnostics list shows
  `UPDATE_MULTIPLE_TARGET_REPEATED` with the ignored columns, a replaced state among them. CLR bulk handlers may replace
  PreOperation Targets attribute collections; PostOperation Target changes reach later steps but not the saved row.

- **Availability.** SDK CreateMultiple and UpdateMultiple work on a table whose catalogue has the message's filter
  (native custom tables do), authorized by the run-as user's roles; otherwise `0x80040800` "The '<message>' method does
  not support entities of type '<table>'. MessageProcessorCache returned MessageProcessor.Empty.". Elastic tables refuse
  SDK bulk with 501 `LocalPluginBulkUnsupported`. A store without an organization catalogue needs
  `serviceProfile.bulkTables` entries (`entity`, `tableType: 'standard'`, `evidence`, `messages`). There is no fixed
  1,000-record limit. Combinations without imported filter evidence report `BULK_MESSAGE_AVAILABILITY_UNQUALIFIED` in
  the capability registry (`dataverse-standard-bulk-availability`).

### Bulk messages of an elastic table

`CreateMultiple`, `UpdateMultiple`, `DeleteMultiple` and `UpsertMultiple` of the Web API run their step once in each of the
stages 10, 20 and 40. After it, the step of the single message runs for every row, in the order of `Targets`. Both have
asynchronous steps too. This was recorded on 2026-12-24 in two runs.

| Message          | Bulk step, stage 40                                        | Step of each row, stage 40      |
| ---------------- | ---------------------------------------------------------- | ------------------------------- |
| `CreateMultiple` | `Targets`; output `Ids` (`Guid[]`)                         | `Create`: `Target`; output `id` |
| `UpdateMultiple` | `Targets` and `NoSqlReadBeforeUpdate` (Boolean); no output | `Update`: `Target`; no output   |
| `DeleteMultiple` | `Targets` (EntityReferenceCollection); no output           | `Delete`: `Target`; no output   |
| `UpsertMultiple` | `Targets`; output `Results` (`UpsertResponse[]`)           | `Upsert`: `Target`; no output   |

- The depth is 1, and no step runs in a transaction. The step of a row has the bulk message of the same stage as its
  parent. `PrimaryEntityId` is set for Create, Update and Delete, and empty for Upsert and the bulk messages.
- **A row named twice** in `UpsertMultiple` is written once with the last value. The `Upsert` steps run for both targets.
- **A step that fails** ends the request with 400 `0x80040265` and its text, without a list of rows. In stage 20 no row is
  written. In stage 40 every row stays, also the refused one. The steps of the rows after it do not run, and the
  asynchronous steps run for the bulk message and for the rows up to the refused one.

Not recorded, because it is outside the purpose of a local development tool: the value of `NoSqlReadBeforeUpdate`
(Mirage answers true) and whether the asynchronous step has it (in Mirage it does not), a step on another message than
`Upsert` that fails, and these messages sent by a plug-in, which Mirage refuses with 501 `LocalPluginBulkUnsupported`.

## Execution context

**Parent context.** For synchronous Create, Update and Delete, PreOperation and PostOperation see the main operation as
`ParentContext`: stage 30, owned by the platform's `ObjectModel Implementation` step (one id per message and table),
inside the transaction, with the PreValidation inputs and shared variables. PreValidation keeps its caller's parent. A
nested operation's PreOperation sees its own main operation, whose parent is the calling step; Depth counts every level.
Every ancestor is readable and reports the observing context's `IsInTransaction` and `InitiatingUserAgent`. A later
operation on a saved row starts a fresh frame. A Web API PATCH upsert's existence read and its Create or Update share
one RequestId, OperationId and CorrelationId.

**Identity.** The caller's identity, business unit and impersonation apply to every step; the organization, root
business unit and SYSTEM are the defaults. Delete's PreOperation, main operation, PostOperation and asynchronous steps
run as SYSTEM (PreValidation as the caller), and JavaScript handlers and web hooks report the same `UserId`. An
impersonating step runs with the impersonated user as `UserId`. Assign's owner Update runs as SYSTEM while the caller
stays the initiating user. `IsApplicationUser` is true exactly when the initiating user is an application user.

**Input parameters and shared variables.**

- Every SharedVariables collection starts with the platform entries: `IsAutoTransact` (false for reads), `AcceptLang`
  (the caller's Accept-Language; empty for SDK requests from a plug-in), `tag` when the request carries one, and on
  Create `DefaultsAddedFlag` (not on a CreateMultiple request). Inside a [`$batch`](dataverse-api.md#batch) change
  set, collections, their parents and jobs add `IsODataTransaction` true and `ODataChangesetRequestCount`, and every
  stage is in the transaction.
- Create PreOperation and PostOperation collections carry `telemetryrootcontext`, a JSON string with local ids.
- After a main operation writes a user-owned table (or an association intersect), the root collection lists it in
  `ChangedEntityTypes` with `Update` (a `Dictionary<string, string>` in the CLR host). GrantAccess, ModifyAccess and
  RevokeAccess add `principalobjectaccess` and `POADistributionChanged` 10760; Merge adds `principalobjectaccess` and
  `POADistributionChanged` 1. A single-record write that queues asynchronous work adds `fileattachment: Create`
  (Mirage adds it before the PostOperation steps; natively Create and Delete show it only after their first
  PostOperation step). Only the root ancestor shows these entries; organization-owned tables are not listed.
- Inputs enumerate in this order: the request's parameters, then `tag` and `FromSandbox`, then platform additions
  (`ConcurrencyBehavior`, `IncludeAnnotations`, `ReturnNotifications`, `AppModuleId`, `IsAppModuleContext`,
  `UpdateContent`, `RelatedEntitiesQuery`), a bridged multiple message's `Targets` last.
- Delete and sandbox SDK requests carry `ConcurrencyBehavior` and `FromSandbox` in PreValidation and main-operation
  inputs only; a plug-in's UpdateMultiple carries `ConcurrencyBehavior` at every stage; a main operation's own Update
  (Assign, SetState, Merge) has none. `FromSandbox` comes only from an immediate CLR caller.
- Web API reads add IncludeAnnotations and ReturnNotifications (Retrieve, with a ColumnSet of the selected columns) or
  IncludeAnnotations, an empty AppModuleId and IsAppModuleContext (RetrieveMultiple). Reads issued outside a plug-in
  carry them false; the platform's own reads (Upsert existence query, N:N intersect check) carry the app-module inputs
  without IncludeAnnotations. An SDK or platform Retrieve has `RelatedEntitiesQuery` null and `ReturnNotifications`
  false.
- A Web API collection GET hands RetrieveMultiple steps a FetchExpression for the first page of 5000
  (`distinct="false" useraworderby="true" no-lock="false" mapping="logical" page="1" count="5000"`, GUIDs braced upper
  case); a step's edited FetchXML is read back into the query. PostOperation's BusinessEntityCollection carries the
  paging cookie with the page's `$orderby` values and first and last keys. A one-to-many `$expand` passes one
  FetchExpression in RelatedEntitiesQuery and its rows in RelatedEntities.
- The MSCRM bypass headers appear as InputParameters (`BypassCustomPluginExecution` Boolean, the others as sent) at
  every stage, on parent frames and on asynchronous jobs.
- The request `tag` (SDK, SOAP, or the HTTP `tag` query parameter) reaches shared variables, is re-projected to its
  canonical value between steps and inherited by nested calls; an explicit tag on a nested SDK request fails with the
  duplicate-key fault. Concurrent requests and batch members have independent tag scopes.
- For synchronous operations OperationId equals RequestId; nested operations inherit both and OperationCreatedOn (whole
  seconds). A request a plug-in issues reports an empty `InitiatingUserAgent`.

**Targets.** A Create Target carries the submitted columns at PreValidation (plus `transactioncurrencyid` on money
tables); PreOperation adds audit, ownership, state and time-zone stamps, never `versionnumber`. A standard table's
Create shows its choice and two-option defaults from PreValidation. `exchangerate` and `<money>_base` first appear at
PostOperation of a write that sets money. An Update Target gains `modifiedon`, `modifiedby` and `modifiedonbehalfby`
after PreValidation. A Web API Update writing a text column as null or empty shows an empty string while the row stores
null. A Power Pages `/_api` write that sends a text column as `''` shows `''` in its Targets; one sent as null stays null. Create allocates its identity before PreValidation; an explicitly submitted primary-key Attribute that is still
empty after PreValidation fails with 400 `0x80040203` "Expected non-empty Guid.". A Create reusing an existing key runs
PreValidation and PreOperation, then answers 412 `0x80040237`. A caller without the table privilege gets 403
`0x80040220`: Create after its PreValidation steps, Retrieve and RetrieveMultiple after PreOperation, Update and Delete
before any step. A Create whose owner the caller's roles do not reach gets 403 `0x80048306` after PreValidation too.

**Images.** Registered aliases and selected columns; pre and post images from the row before and after the operation
(Assign and SetStateDynamicEntity included). Context4 image collections fill per stage in execution order; PostOperation
starts from the final PreOperation pre images plus, on Update, the platform's `PreBusinessEntity` image (the base
attributes of the table's published duplicate-detection rules, minus Target columns). Asynchronous steps receive
`AsynchronousStepPrimaryName` (primary name and key). Image attributes follow the stored row's column order. Decimal
values carry their storage scale; references carry the primary name of their row (`EntityReference.Name`).

**Formatted values.** Images label booleans, choices (`; Red; Blue; ` for multi-select), named references, money (record
currency symbol at column precision), decimals, numbers and dates (ISO text in the calling user's time zone, from
`usersettings.timezonecode`, else UTC). A Create Target carries them from PreOperation; an Update Target only when the
request entered as UpdateMultiple or UpsertMultiple. Native recordings came from one UTC en-US user; other time zones
and cultures are local models. Rows a plug-in reads (Retrieve, RetrieveMultiple, related and linked rows) carry the texts
the Web API answers for the same columns, dates included. A label that a mock or a step set stays; an Update ignores the
labels of its Target.

**Generated classes.** In a plug-in assembly with `[assembly: ProxyTypesAssembly]` (the output of `pac modelbuilder`), the
rows its organization services answer are instances of its table classes, so LINQ through `OrganizationServiceContext` and
casts work. `IProxyTypesAssemblyProvider.ProxyTypesAssembly` on the service factory names another assembly for the services
created after it is set. A table without a class stays `Entity`, and so do the Target and images of the context
(`ToEntity<T>()` converts them). `SaveChanges` takes the id of a new row from Windows; on macOS and Linux Mirage gives the
SDK a source of its own, which needs an SDK with that hook (the current ones have it), else set `Id` on the row yourself.

**Values.** `multiselectpicklist` columns use `OptionSetValueCollection`; Float/Double columns stay `System.Double`;
lookups with exactly one target table become `EntityReference` (a raw GUID with several targets fails with
`LocalPluginSdkUnsupported`). Money, Decimal and Int64 travel as exact strings. Byte arrays, SDK arrays,
`EntityReference.KeyAttributes`/`RowVersion`, `AliasedValue`, query types, `ParameterCollection`, string-keyed
dictionaries and `OrganizationRequest`/`Response` keep their SDK types; unknown classes fail explicitly.
`mapping.sdkRowVersionColumn` exposes a source row version as `Entity.RowVersion`. Ambiguous duplicate tuples fail with
`LocalPluginValueAmbiguous`; accessor or prototype edits of JavaScript invocation state fail with
`LocalPluginStateMutationUnsupported`.

**Table names of references.** When a lookup has one target table, or a relationship is many-to-many, Mirage looks the ID up
in that table and ignores the table name of the `EntityReference`, as Dataverse does. The value reads back with the real
table. This covers Create, Update, CreateMultiple, UpdateMultiple, Associate and Disassociate from CLR plug-ins, JavaScript
handlers and the SOAP endpoint. A name that is no table fails with `0x80041102`; an ID the real table does not have fails with
`0x80040217` and names the real table. An empty name is ignored too, in a Create or an Update by a plug-in and in every
write over SOAP. The answer to an unknown
table name is recorded for lookups; for Associate and Disassociate it is a local model. Lookups to several tables (Customer,
Owner, regarding and other polymorphic lookups) and one-to-many associations use the name.

A Create or an Update by a plug-in or over SOAP refuses a name that a lookup to several tables does not take, as
recorded:

| Reference                                 | Custom lookup to several tables, custom Customer lookup | Owner                                        |
| ----------------------------------------- | ------------------------------------------------------- | -------------------------------------------- |
| Names a target, the ID is not a row of it | `0x80040217`                                            | `0x80040217`                                 |
| Names a table that is no target           | `0x80040205`                                            | Create: `0x8004023b`<br>Update: `0x8004049e` |
| Names no table                            | `0x80041102`                                            | `0x80041102`                                 |
| Has an empty name                         | `0x80040203`, whatever the ID                           | Looked up as a user, see below               |

An owner with an empty name is looked up in `systemuser`: an ID that is no user fails with `0x80040217`, an Update with a
user is accepted and a Create with a user fails with `0x80040530`. `0x80040203` names the first relationship of the
column. Dataverse takes the one that was created first; Mirage takes the first one in the export, so the name in the text
can differ.

Over SOAP, `Upsert`, `CreateMultiple`, `UpdateMultiple` and `UpsertMultiple` answer the same for a lookup to one table and
for a custom lookup to several tables, with these differences:

- A bulk message looks up all rows of a custom table together. Missing ones fail in one fault for the whole message,
  `0x80040217` with the text `<table> With Ids = <id>,<id> Do Not Exist`. A name that is no table is refused before that.
- The fault does not say which element failed, and no row of the message is written.

Mirage has no recorded answer for the shapes below, so codes and texts can differ from Dataverse:

- A Customer or an Owner column in `Upsert` and in bulk messages, and an empty name in a lookup to several tables there.
- An `Upsert` or a bulk message sent by a plug-in.
- Missing rows of a standard table in a bulk message, and bulk messages through the Web API.
- The other standard columns with several targets, such as `regardingobjectid`.
- A reference with a null name, and names in another letter case.

**Portal context.** An explicit trusted portal transport supplies `IsPortalsClientCall` and `PortalsContactId` from the
active local Contact; nested SDK operations clear both. A portal call (basic and multistep form writes, multistep
session rows, Web API) reports `IsPortalsClientCall` true and `PortalsContactId` the signed-in contact, and its `UserId`
and `InitiatingUserId` are the site's host application user, in its synchronous steps, its
asynchronous jobs and its web hook contexts, with enhanced authorization enabled (state 3) or not (state 0), as both
hosted captures show: the caller is the application user, not the visitor's mapped user. A local runtime creates that
user (`# Portals-<site>`, the website record's name without a trailing ` - <subdomain>`, unless
`observed.portalApplicationUserId` names an existing one) before the first portal write (any non-GET portal request);
with standard authorization a portal read creates none and, before any write, reports the visitor's contact. A real-time classic workflow
that runs inside a portal call (an interpreted designer workflow triggered by the call's write) keeps
`IsPortalsClientCall` true and `PortalsContactId` the contact on its writes at depth 2, while a plug-in's own SDK
calls clear both; a background workflow job's operations report false and the empty GUID. The Update that Dataverse runs
inside a one-to-many Associate belongs to the portal call too and has the same caller. This is recorded for the create
dialog of a subgrid (2026-12-24, two runs). For `$ref` requests on a collection, for a row created through the collection
of its parent and for Disassociate the caller is not recorded: Mirage uses the same rule. The workflow's reads of
its records do not reach the plug-in pipeline, and a trusted pack handler's writes are its own API calls, so neither
carries the portal facts. Evidence-qualified `context.interfaceVersion: 7` supplies
environment id, tenant id, application-user status and user-agent presence.

## SDK calls from plug-ins

`IServiceProvider` supplies the execution context, tracing, `IOrganizationServiceFactory`,
`IServiceEndpointNotificationService` (posts the RemoteExecutionContext to a loopback web hook or
[local JSON queue or topic](messaging-and-outbox.md#explicit-posts-from-clr-plug-ins)), `ILogger`
(`PLUGIN_CLR_TELEMETRY`, not the trace log), `IFeatureControlService` and `IManagedIdentityService` (cannot acquire a
token locally); any other service type is null.

`CreateOrganizationService(userId)` runs as that user: `null` is SYSTEM, `Guid.Empty` the step's `UserId`, another id
that system user. For a missing or a disabled user the factory still answers a service, and its first request faults with
`0x80040217` or `0x80040225`; the organization's own SYSTEM and integration users run although they are disabled. That user is `UserId` and `InitiatingUserId` of the nested
contexts and their jobs. Calls are authorized by the user's security roles like Web API calls (a missing privilege is
`0x80040220`, a row or a new row's owner out of reach `0x80048306`; SYSTEM is not checked). On a store without a Dataverse security model the descriptor's `serviceProfile`
(and `sdkCallerProfiles` for other users) grants access instead.

`IOrganizationService.Execute` takes the SDK's request classes and a generic `OrganizationRequest`; a typed request
answers its typed response class (`WhoAmIResponse`), a generic one the base `OrganizationResponse`. Supported:

- Record, platform and custom API messages; WhoAmI; RetrieveVersion; the metadata reads (RetrieveEntity,
  RetrieveAttribute, RetrieveAllEntities, RetrieveRelationship, RetrieveOptionSet, RetrieveAllOptionSets).
- ExecuteTransaction (all or nothing, `ExecuteTransactionFault.FaultedRequestIndex`; requests run at the caller's depth
  in its transaction) and ExecuteMultiple (per-item faults, `ContinueOnError`, `ReturnResponses`; each request is a new
  root operation two levels below the caller with its own CorrelationId). Writes stay in the caller's savepoint.
- Update and Delete honour `ConcurrencyBehavior` (`0x80060882` stale `RowVersion`, `0x80060883` without one); Create
  carries `RelatedEntities` as a deep insert; Retrieve answers `RelatedEntitiesQuery`.
- Create and Update of an activity take its party lists (`from`, `to`, `cc` and `bcc` of an email) as an `EntityCollection` or
  `Entity[]` of `activityparty`. A list in an update replaces the parties of its own type. The service of a JavaScript handler
  takes the same lists as arrays of `{ partyid: { id, logical_name }, addressused }`.
- A value for a file column in Create, Update, Upsert or a `*Multiple` request is ignored without an error, as recorded.
- `UnMaskedData` on Retrieve and RetrieveMultiple, under the Web API's `CanReadUnmasked` rule.
- Web API actions and functions with a synchronous handler, `AddToQueue` among them. Any other one, such as `SendEmail`,
  is refused with 501 `LocalPluginSdkUnsupported` before its steps run, and writes nothing.
- BulkDelete (`BulkDeleteRequest`, a `QueryExpression[]` QuerySet): answers `BulkDeleteResponse.JobId` at once, as
  [Learn](https://learn.microsoft.com/dotnet/api/microsoft.crm.sdk.messages.bulkdeleterequest) documents. The run-as
  user needs `prvBulkDelete` and Read and Delete on each queried table. The Bulk Delete system job (`asyncoperation`
  13 and its `bulkdeleteoperation` row) is written in the calling step's transaction, so a rolled-back step leaves no
  job, and runs on the store's scheduler after that commit (`advance()` with a manual scheduler), as the
  [Web API action's job](dataverse-api.md#async-operations): it deletes each match as the run-as user through the
  Delete pipeline, and the others are still deleted when it cannot delete a row: the job still ends Succeeded,
  `failurecount` counts the row once and two `bulkdeletefailure` rows name it, one with the row's error
  (`1 record(s) failed to be deleted. Error: <message>`, `-2147220891` for a plug-in's exception) and one with
  `-2147187659` ("One or more records consistently failed to be deleted…"), as observed on one hosted environment.
  `StartDateTime` is kept in whole seconds as `asyncoperation.postponeuntil` and `bulkdeleteoperation.nextrun`, also
  when it is now or past (both null without one); a later one keeps both rows Suspended (1) / Waiting (10) until that
  time, when the job turns Ready and runs (`advance()` to that time with a manual scheduler), as observed on one
  hosted environment. Rows that a cascade removed are counted as in the Web API action's job. `RecurrencePattern` repeats it by days only, with the refusals of the Web API action.
  `SendEmailNotification`, the recipients and `SourceImportId` are ignored.

Faults: a missing row is `0x80040217` ("Entity '<table>' With Id = <id> Does Not Exist"), an undeclared column
`0x80041103`; organization failures arrive as `FaultException<OrganizationServiceFault>` with the Web API's code for the
same failure. `NotSupportedException` (`LocalPluginSdkUnsupported`) marks a local gap, never a native fault:
asynchronous handlers, metadata writes, RetrieveMetadataChanges with a query, `SubQueryExpression`,
multidimensional arrays and non-SDK value types. A nil Retrieve ColumnSet fails
with the argument fault; a nil QueryExpression ColumnSet selects only the primary key.

**Record pipeline.** SDK Create, Update, Delete and Retrieve (and the flow Dataverse connector) run the organization
record pipeline: state defaults, synchronous record hooks (business rules, computed-column refusal, currency, state
transitions, duplicate detection, column security, rollup marking, cascade), audit columns, row version and the
alternate-key answer (412 `0x80060892`); reads apply the read projection. A pre-operation hook that answers a promise
(an async-only Power Fx adapter, attachment bytes routed to a storage provider) refuses the call with 501
`SdkAsyncPreOperationUnsupported` naming its module, before anything is stored. A virtual table without a provider
refuses the SDK write with 501 `VirtualProviderMissing`; one with a provider needs its synchronous operations (see
[virtual providers](dataverse-contract-modules.md#virtual-providers)). A post-operation hook that returns a promise
finishes after the call returns, outside its savepoint; a failure records `SDK_DEFERRED_EFFECT`.
`profile.pipeline.level` reports `behaviour` for writes and reads and `contract` for asynchronous hook effects;
without an organization on the store the service writes directly and reports `inventory`.

## Asynchronous steps and system jobs

Each accepted asynchronous run is written as a Ready `asyncoperation` (System Event, `operationtype` 1) inside the
transaction that commits the triggering write, so a rolled-back write leaves no job. One runner per store runs Ready
jobs in table order on the organization scheduler (the next turn by default; `runDue()`/`advance(ms)` on a manual
scheduler). A run claims the job (Locked), then records Completed/Succeeded (30) or Completed/Failed (31) with
`message`, `friendlymessage` and `errorcode`; a succeeded job is removed when its step has `asyncautodelete`. With the
Dataverse API off the job row is only the queue entry and is removed when the run ends.

- **Start delay.** A job waits the Dataverse API setting
  [`asyncStartDelayMs`](dataverse-api.md#enable-it) (default 1000 ms, the floor of the 0 to 6 s native pickup) before it
  may start, so a follow-up write sent right after the response still reaches it; `postponeuntil` stays null. The
  delay is measured on the store's clock: a test passes the same `fixedClock` to the store (`createSimulator({ clock })`)
  as to its manual scheduler, so that `advance(ms)` makes the job due.
- **Cancellation.** Deleting a row cancels every waiting job regarding it inside the deleting transaction (3/32,
  `friendlymessage` "This system job was canceled because a referenced record was deleted."). A job whose step was
  deleted ends Failed (`0x8004418b`, `message` "Could not find plugin step description."); one whose step was disabled
  is Canceled (`friendlymessage` "Skipping Async Operation ... is in disabled state"). A job cancelled (statecode 3)
  before it starts does not run.
- **Failure.** A failed plug-in job has `errorcode` `0x80040265` (stored as -2147220891), the authored text as
  `friendlymessage` and the trace block (`Plugin Trace:` ... `Error Message:`) as `message`.
- **Retry.** `InvalidPluginExecutionException(OperationStatus.Retry, ...)` returns the job to Ready with a fresh
  invocation; a step that always asks for Retry executes five times and ends Failed with `retrycount` 4, as recorded
  natively. Retry delays are local scheduler turns, not the native back-off.
- **Context.** An asynchronous step sees the operation as it stood when PostOperation began (synchronous PostOperation
  edits do not reach it) and at most four parent frames, outside a transaction, without images. A request it issues is a
  new root operation of the originating request at the job's Depth + 1.
- **Limits.** Runs are never dropped: past each 100 queued runs a `PLUGIN_ASYNC_BACKLOG` diagnostic is recorded. Only
  the depth guard (`PLUGIN_ASYNC_LIMIT`, a chain of 12 asynchronous runs) skips runs. An asynchronous step that a workflow
  job queued above Depth 12 runs, but its own requests are refused (local model).
- **Restart.** Ready jobs live in the state file. Mirage runs them once, at the end of the next start, when the plug-in
  steps, the flow run store, the listeners and the companion services of every site are ready. The same moment continues
  saved bulk deletes and flow waits. A start that fails leaves them for the next one. A job left Locked by an interrupted process returns to Ready with `COMMITTED_JOB_RECOVERED`; this is
  at-least-once, so an external effect may repeat. `settleCommittedWork` (reload, stop, `backend.settle()`) waits for
  queued jobs and due scheduler tasks; with a manual scheduler it waits only for running work, and a job blocked on a
  not-yet-due task is finished by the `advance(ms)` that makes it due.
- **Classic workflows.** A background classic workflow run (mode 0 trigger) is a committed job of kind `workflow` with
  `operationtype` 10, run the same way ([workflows](dataverse-api.md#workflows)).

Web hook jobs are described under [webhooks](#webhooks). Cloud scheduling, service protection and worker recovery are
not reproduced.

### Test asynchronous steps with your own clock

A test that waits for an asynchronous step is slow and can fail by chance. Give the runtime a clock that only the test moves:
then nothing starts before the test says so, and everything that is due has run when `advance` returns. This pack
models two asynchronous steps of an export, of which the first starts the second, and a
[delayed rule](data-packs.md#delayed-rules):

```js
// orders.mjs
const mapping = (name) => ({ entitySet: `${name}s`, idColumn: `${name}id`, nameColumn: 'x_name' });
export default {
  id: 'orders',
  name: 'Orders',
  description: 'What the plug-ins and the warehouse do with an order',
  matches: () => true,
  pluginSteps: {
    // Create of x_order: write the invoice, as SYSTEM.
    '7a1d0000-0000-4000-8000-000000000011': ({ record, organizationService }) => {
      organizationService(null).create('x_invoice', { x_name: record.x_name });
    },
    // Create of x_invoice: write the log row.
    '7a1d0000-0000-4000-8000-000000000012': ({ record, organizationService }) => {
      organizationService(null).create('x_log', { x_name: `Invoice for ${record.x_name}` });
    },
  },
  presets: () => ({
    orders: {
      name: 'Orders',
      description: 'No orders yet',
      mappings: { x_order: mapping('x_order'), x_invoice: mapping('x_invoice'), x_log: mapping('x_log') },
      tables: { x_order: [], x_invoice: [], x_log: [] },
      plugins: [
        {
          id: 'order-shipped',
          name: 'The warehouse reports an order after a minute',
          entity: 'x_order',
          enabled: true,
          operations: ['create'],
          after: { delayMs: 60_000 },
          set: { x_status: 'shipped' },
        },
      ],
    },
  }),
};
```

```js
// orders.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSimulator } from 'paqvilo/mirage';
import { createScheduler, fixedClock } from 'paqvilo/mirage/testing';

test('an order gets its invoice, the log row and the report of the warehouse', async (t) => {
  const clock = fixedClock(Date.parse('2026-12-31T22:00:00Z'));
  const scheduler = createScheduler({ clock, manual: true });
  const app = await createSimulator({ projectFile: './mirage.project.yml', port: 0, watch: false, clock, scheduler });
  t.after(() => app.close());
  // Moves the clock, runs what is due by then and waits until its writes are done.
  const advance = async (ms) => {
    await scheduler.advance(ms);
    await app.settle();
  };
  const names = (table) => app.store.tableRows(table).map((row) => row.x_name);

  await app.store.create('x_order', { x_name: 'Bikes' }, { admin: true });
  assert.deepEqual(names('x_invoice'), []);

  await advance(1000);
  assert.deepEqual(names('x_invoice'), ['Bikes']);
  assert.deepEqual(names('x_log'), [], 'the second step has a start delay of its own');

  await advance(1000);
  assert.deepEqual(names('x_log'), ['Invoice for Bikes']);

  await advance(58_000);
  const [order] = app.store.tableRows('x_order');
  assert.equal(order.x_status, 'shipped');
  assert.equal(new Date(order.modifiedon).toISOString(), '2026-12-31T22:01:00.000Z');
});
```

- Pass the same `clock` to the scheduler and to `createSimulator`. Without it the start delay is measured on another clock.
- Each asynchronous step waits [`asyncStartDelayMs`](dataverse-api.md#enable-it), 1000 ms by default, from its own queueing.
  A step that another one starts therefore needs one more `advance`.
- Flow recurrences, flow waits and bulk jobs are on the same scheduler.
- [`simulator.time`](time.md#from-a-test) needs no scheduler of yours, when the start delay is not what you test. After
  `time.set(at, { frozen: true })` an asynchronous step starts without a delay, so `settle()` waits for the whole chain,
  and `time.advance('1m')` runs the delayed work. It is refused with `ClockOwnedByCaller` when you pass a `clock`.

## Webhooks

A step whose event handler is a service endpoint with contract 8 (Webhook) posts the `RemoteExecutionContext` JSON
with `x-ms-dynamics-organization`, `x-ms-dynamics-entity-name`, `x-ms-dynamics-request-name` and
`x-ms-correlation-request-id`. `authtype` WebhookKey (4) sends `?code=<value>`, HttpHeader (5) adds headers,
HttpQueryString (6) adds query parameters; `authvalue` is read as XML settings, JSON or key/value text. Above 256 KB,
`ParentContext`, `InputParameters`, `PreEntityImages` and `PostEntityImages` are removed and
`x-ms-dynamics-msg-size-exceeded` is sent. 502, 503 and 504 get one more attempt; each attempt times out after 60
seconds. Message inputs keep their typed shapes; unknown SDK value types fail with `LocalWebhookContextUnsupported`.

- **The user of a change.** A write that no Dataverse user sends (the administration, a pack rule, a data pack) still
  names one in `InitiatingUserId`, `UserId` and `BusinessUnitId`: the system user of the row's `modifiedby`, else
  `SYSTEM`. The administration does not stamp `modifiedby`, so there it is the user of the last stamped write. This is a
  local choice, not a recorded platform rule.
- **Loopback, and the origins that you list.** Mirage contacts an endpoint only when its host is `localhost`,
  `*.localhost`, `127.0.0.0/8` or `::1`, or when [`webhookOrigins`](#webhookorigins) lists its origin. `TriggerServiceEndpointCheck`
  has the same rule; an `odata.callback` address must be loopback. A loopback name is resolved first and refused unless
  every address is loopback; redirects are refused. Any other URL, or a missing endpoint row, is never contacted and
  records `WEBHOOK_NOT_CONTACTED` (host only): a synchronous step lets the operation continue; an asynchronous step
  writes a Canceled job (32) "Simulator: endpoint not contacted (loopback webhooks only)". The platform's 80/443 port
  restriction is not applied.
- **Synchronous** steps wait for the endpoint inside the operation. 2xx lets it commit; anything else, or no answer,
  fails it with "Endpoint unavailable" (`0x80040265`) and rolls back. A request already sent cannot be recalled:
  `SERVICE_ENDPOINT_SENT_BEFORE_ROLLBACK` or `SERVICE_ENDPOINT_SEND_INDETERMINATE` records it. While the endpoint has not
  answered, other requests, also those of the endpoint itself, read and change the committed rows, as
  [during CLR execution](#service-callbacks-during-clr-execution). SDK calls from plug-ins post through the synchronous I/O
  bridge worker.
- **Asynchronous** steps post after commit; a non-2xx answer leaves a Failed job (31). The job stays Locked while its
  POST runs without holding back later jobs; if its row is gone when the answer arrives, `PLUGIN_ASYNC_JOB_MISSING` is
  recorded. Query failed jobs by `statuscode` 31 and `owningextensionid`.
- **Queues and topics.** Contracts 2, 5 and 6 go to the local message bus when `providers.messaging.endpoints` maps the
  endpoint, else fail with `SERVICE_ENDPOINT_UNMAPPED` ([messaging](messaging-and-outbox.md#service-endpoint-delivery)).
- **Event Hubs and Event Grid.** Contracts 7 and 9 support explicit
  [local JSON capture](messaging-and-outbox.md#local-event-capture) on the built-in bus.
  Incompatible event mappings, missing messaging providers and unsupported contracts produce
  `WEBHOOK_NOT_DELIVERED` and cancel asynchronous jobs.
- A Solution step is a web hook step when its export names `ServiceEndpointId` or `EventHandlerTypeCode` 4618, or a bare
  `EventHandler` matching no plug-in type. The `serviceendpoint` row comes from organization data, such as a pack.
- `TriggerServiceEndpointCheck` probes a contract 8 endpoint only on loopback (204 for 2xx, no authentication sent); a
  mapped queue, topic or compatible event capture answers 204 without sending. Other configurations answer 400.

### webhookOrigins

A web hook can call a service in another container when the project lists its origin:

```yaml
webhookOrigins:
  - http://backend:8080
  - https://worker.contoso.test
```

- Write it in the catalogue's `mirage` mapping or at the top of the project file. Without it only loopback is called.
- Each entry is one exact origin: scheme, host and port, in lower case, as in
  [`dataverse.publicOrigins`](dataverse-api.md#public-names-through-your-gateway). Unlike there, `http` is accepted for
  every name. The start refuses a path, user name, password, wildcard, default port (`:80` for `http`) or loopback name.
- An address with a user name or password is refused, and so is every redirect, also one to an origin of the list.
- Link-local, cloud metadata and multicast addresses, such as `169.254.169.254`, `fe80::1` and `fd00:ec2::254`, are never
  called: not as an entry, and not when a listed name leads to one (`WebhookAddressRefused`). The name is looked up once
  for each request, its addresses are checked, and the request goes to a checked address.
- `WEBHOOK_NOT_CONTACTED` names the refused host and this setting. `mirage status`, `links.webhookOrigins` of the
  [state](sim-administration.md) and the preflight finding `WEBHOOK_ORIGINS` name the listed origins.
- The request carries what the registered step sends, with its key and record values. Do not list an address of a real
  environment.
- The list is for registered web hooks. Service Bus, connectors, flows, storage and
  [plug-in code](#clr-plug-in-http) keep their own rules.

## Uploaded assemblies run by default

A registered, enabled step whose type belongs to an assembly with uploaded `content` runs it in the CLR host without a
trust step (mode `clr`; pack handlers, web hooks and a `/_sim/` choice keep precedence), as the platform runs every
registered plug-in. A custom API main operation whose type is in such an assembly runs the same way. This is a local
contract: the host is the local CLR host described below, not the platform sandbox.

A start reports a step that should run in `clr` and has neither uploaded content nor a trusted descriptor as
`PLUGIN_CLR_PREPARATION_FAILED`. When the `operations` setting or a startup profile asks for that mode, the start is
refused instead.

A project that models this logic itself, or runs without the SDK, sets `uploadedAssemblies: placeholder` in the
catalogue's `mirage` section or the project file ([configuration](../../docs/configuration.md)): such steps then start
as placeholders in every state, `/_sim/api/operations` reports them with `defaultMode: "placeholder"` and
`defaultModeSource: "uploadedAssemblies"`, and a `/_sim/` choice still selects `clr` for one step. Pack handlers and
web hooks keep their precedence; preflight names the setting as each step's `resolution.modeSource` (`runtime state`
once a `/_sim/` choice replaces it). To switch all of these steps of a running runtime, send
`{"uploadedAssemblies":"placeholder"}` to
[`PATCH /_sim/api/operations`](operations.md#change-several-operations-at-once). To model only some steps, set their
[default mode](operations.md#default-modes) to `placeholder` instead. A custom API main operation on such bytes answers
as a custom API without a plug-in type: its registered steps run and it returns no output values of its own.

On first run Mirage writes the stored bytes, with the package's other `lib/` assemblies of the same target framework,
into an owned directory under the project's ignored `.paqvilo/plugin-assemblies`, and compiles the host there. Steps on
the same content share it; changed content is prepared again; a deleted step, assembly or package closes its runtime and
removes the directory. A step that runs at that moment ends in the version it started in; new calls run the new one. Only
the stored bytes (with the package's assemblies) and the SDK are loaded, and every run checks the prepared files again. The
project folder may be reached through a link, such as a Windows junction. A link in the project's own path to that
directory is refused.

A stop removes the directories of its runtime. A killed runtime leaves them, and the next start removes them. An
`owner-<tag>.json` file beside them records the host, PID and start time of their process, so the directories of a running
one stay.

A directory of an older Mirage has no such record. The next start removes it when no live process can use it:

- It is older than the last start of the computer.
- It is a `clr-pool-` or `clr-run-` directory older than ten minutes, and no process has its name in its command line.
- No Node.js process that runs now started before the directory was made.

Otherwise it stays, and `PLUGIN_CLR_FOLDERS_KEPT` in the diagnostics list gives its path and the process numbers. A prepared
directory (`clr-<hash>-`) often stays while another Node.js program runs that is older. It goes at a start after that program
ended or the computer restarted. When no older Mirage runs, you can delete it yourself.

A running virtual machine that is older than the directory (Docker Desktop, WSL) counts as a possible user, because its
processes are not visible. On Windows this check applies only to directories containing
`paqvilo-plugin-host.runtimeconfig.json`. The modern .NET host creates that file on Windows too.

In a container, in WSL and on a network share, a directory without a record is removed once it is a week old and older than
the last start of the system.

`Microsoft.Xrm.Sdk.dll` is found through `PAQVILO_XRM_SDK` (a path; a missing file fails rather than falling back), then
the newest `microsoft.crmsdk.coreassemblies/<version>/lib/net462` in the NuGet packages folder (`NUGET_PACKAGES`, else
`~/.nuget/packages`), then the toolkit checkout's `.paqvilo/ci/sdk-reference/reference/lib/net462` (restored by
`npm run ci:prepare`). A `Microsoft.Crm.Sdk.Proxy.dll` beside it is supplied too. Use version 9.0.2.49 or later of the
package: the host implements `IPluginExecutionContext4`, which older versions such as 9.0.2.42 do not have. Microsoft
assemblies are not distributed with the toolkit.

### Choosing the plug-in host

Windows defaults to .NET Framework, the closest match to the Dataverse sandbox. To run the same plug-in under
modern .NET on Windows, install a [.NET SDK](https://dot.net) 10 or later and set this in PowerShell before starting
Mirage from that terminal:

```powershell
$env:PAQVILO_CLR_RUNTIME = 'dotnet'
```

Keep `uploadedAssemblies: clr` for uploaded plug-ins. Restart Mirage after changing the setting. To return to
the Windows default, use `$env:PAQVILO_CLR_RUNTIME = 'netfx'` or remove the variable. The choice applies to all
CLR plug-ins and classic workflow activities in the process. If the selected SDK is missing, the step reports
the failure without switching hosts.

On macOS and Linux, and on Windows with `dotnet` selected, the SDK compiles the managed host locally as
`paqvilo-plugin-host.dll` and the installed `dotnet` command runs it, so no program file of the toolkit is written or
started. The original .NET Framework plug-in and `Microsoft.Xrm.Sdk.dll` load unchanged.
The SDK is found
through `DOTNET_ROOT`, `PATH` or its standard install folders; the first build restores the .NET 10 reference pack, the
WCF client (`System.ServiceModel.Primitives` and `System.ServiceModel.Http`),
`System.Configuration.ConfigurationManager`, `System.Runtime.Caching`, `System.Runtime.Serialization.Formatters`,
`System.CodeDom`, `System.Security.Permissions` and `System.Data.SqlClient` from NuGet, and later builds run offline. On
Linux .NET also needs the ICU library (`libicu`, or `icu-libs` on Alpine): the host uses culture data, so it never runs
in .NET's invariant globalization mode. Every host runs in UTC with the sandbox's en-US culture.

On Windows, features that need a .NET SDK, including the Functions startup hook, check `DOTNET_ROOT`, then `PATH`,
then `%ProgramFiles%\dotnet`, `%USERPROFILE%\.dotnet` and `%LOCALAPPDATA%\Microsoft\dotnet` for a usable SDK.
The Windows hosts set UTC inside the host process before each call. A plug-in that clears the time zone cache
can see the machine's zone for the rest of that call. The modern host checks the runtime's internal time zone
cache and fails if it cannot establish UTC. Use a cache path without semicolons on volumes without short file names.

A capability probe registered in a Dataverse environment showed that the sandbox runs plug-ins in full trust on the .NET
Framework: `System.Web`, `BinaryFormatter`, code pages, `System.Drawing`, the file system, the registry and secondary
`AppDomain`s all work there. On modern .NET the host supplies what modern .NET does not ship by itself, and answers as
the sandbox does:

| API                                                                                                    | On modern .NET                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `System.Web.Script.Serialization` (`JavaScriptSerializer`, converters, type resolvers, `ScriptIgnore`) | Paqvilo's `System.Web.Extensions`, built from source beside the host                                                                             |
| `HttpRuntime.Cache` (`System.Web.Caching.Cache`), `HttpContext.Current`, `HttpRuntime.AppDomainAppId`  | Paqvilo's `System.Web`: an in-memory cache with expirations, priorities, dependencies and callbacks; the context and the id are null             |
| `System.Web.HttpUtility`                                                                               | Paqvilo's `System.Web`, with the .NET Framework's query strings and path encoding; .NET itself for the rest                                      |
| `ConfigurationManager` (`System.Configuration`)                                                        | Microsoft's `System.Configuration.ConfigurationManager` package; `AppSettings` is empty, as in the sandbox                                       |
| `MemoryCache` (`System.Runtime.Caching`)                                                               | Microsoft's `System.Runtime.Caching` package                                                                                                     |
| `BinaryFormatter`                                                                                      | Microsoft's `System.Runtime.Serialization.Formatters` package, switched on                                                                       |
| `BasicHttpBinding`, `WSHttpBinding` and the other WCF HTTP bindings of a generated service client      | Microsoft's `System.ServiceModel.Http` package                                                                                                   |
| `SignedXml`, `EncryptedXml` and the CMS classes of `System.Security`                                   | Microsoft's packages, which the WCF client already brings, through Paqvilo's `System.Security`                                                   |
| `ProtectedData` and `ProtectedMemory` (`System.Security`)                                              | Windows uses DPAPI for `ProtectedData`. Other platforms use a private user key in `paqvilo/protecteddata`. `ProtectedMemory` uses a process key. |
| Windows code pages (`Encoding.GetEncoding(1252)`, `"shift_jis"`) and UTF-7                             | The code pages provider of .NET, registered by the host; UTF-7 switched on                                                                       |
| `SqlConnection`, `SqlConnectionStringBuilder`, `SqlException` (`System.Data.SqlClient`)                | Microsoft's `System.Data.SqlClient` package                                                                                                      |
| `CodeDomProvider` (`System.CodeDom`)                                                                   | Microsoft's `System.CodeDom` package; compiling code is not supported on modern .NET                                                             |
| `ReflectionPermission`, `SecurityPermission` and the other code access security types                  | Microsoft's `System.Security.Permissions` package; `Demand()` passes, as in the full-trust sandbox                                               |

A plug-in's own copy of an assembly the host supplies is not loaded: its .NET Framework build only forwards to the
framework. Its other dependencies are, unless modern .NET has an assembly of that name.

A classic (unpackaged) assembly referencing `Newtonsoft.Json` gets version 13.0.4 by default. On its first run Mirage
looks in the NuGet global packages folder and uses the .NET SDK to restore that pinned package if absent. For offline
use, or on Windows without a .NET SDK, restore it ahead of time. .NET Framework uses the `net45` DLL and modern .NET uses
`net6.0`. A package continues to supply its own dependencies.

A reference to an assembly in the package binds the file `<assembly name>.dll` beside the plug-in. The version does not
matter: the file may be older or newer than the reference, with a strong name or without one. So a package needs no
binding redirects. A file with another name, such as `Contoso.Helper.v2.dll`, or in a subfolder is not used. When there is
no matching file, the call fails with 400 `0x80040224`:

```text
Could not load file or assembly 'Contoso.Helper, Version=2.0.0.0, Culture=neutral, PublicKeyToken=…' or one of its dependencies. The system cannot find the file specified.
```

This is what the Dataverse sandbox does, recorded on 2026-12-23 in two runs, and for a file in a subfolder again on
2026-12-24. A plug-in that catches the `System.IO.FileNotFoundException` reads the same text on every platform. The files
in `dependencies` of a trusted descriptor follow the same rule.

An upload of a package whose plug-in assembly has no `TargetFrameworkAttribute` is refused with 400 `0x80040265`, as in
Dataverse (eight packages, recorded on 2026-12-23 and again on 2026-12-24). A normal SDK build adds the attribute; a
build with `csc` alone needs it in the source. Dataverse accepts `.NETFramework,Version=v4.6.2`; its answer to other
frameworks is outside the purpose of a local development tool and not recorded. Mirage accepts them.

A reference to an older version of the SDK or of this `Newtonsoft.Json` binds the version that is supplied. A reference to
a newer version than the supplied one is refused; what Dataverse does with it is not recorded. On .NET Framework this applies to
assemblies with a strong name only: without one, .NET Framework ignores the version and binds the supplied file. An
assembly .NET Framework has itself, such as `System.Net.Http`, comes from there and not from the package.

A plug-in can embed an assembly and load it in its own `AppDomain.AssemblyResolve` handler. The handler is asked only for
an assembly the package does not have: a file `<assembly name>.dll` in the package wins, also when it is older than the
embedded copy, or newer. A plug-in that calls `Assembly.Load` on its embedded copy itself before the first use has that
copy as an object, but its references still get the file of the package, also when its handler returns the copy. Dataverse
does the same, recorded on 2026-12-24 in two runs. Remove that file from the package when the plug-in needs its embedded
copy.

An assembly that Mirage supplies and the package does not have, such as this `Newtonsoft.Json`, is different on .NET Framework:
the handler is asked before an older reference with a strong name gets the supplied version. Modern .NET binds
the supplied version first.

`Microsoft.Xrm.Sdk`, `Microsoft.Xrm.Sdk.Workflow` and `Microsoft.Crm.Sdk.Proxy` are the exception. An older reference to
one of them gets the supplied version on every platform, also when the plug-in brings its own copy: the host's objects
have the types of the supplied version only. On .NET Framework a configuration file beside the host redirects these references.

When the plug-in's handler throws an exception, the reference still gets the supplied version. When there is none, that
exception is the reason why the load fails.

.NET Framework does not load an assembly whose path has 260 characters or more. When a plug-in needs a dependency in such
a path, the error names the file and the length. Use a shorter project or cache path.

An explicit sandbox folder replaces the default. Use an empty folder to disable it, or put your required
`Newtonsoft.Json.dll` there along with any other dependencies. Set
`pluginSandboxAssemblies` (catalogue `mirage` section or project file, relative to that file) to a folder of those
assemblies, trusted like data packs: every top-level `*.dll` (at most 100, each a .NET assembly of at most 32 MiB, no
links) is a dependency of every uploaded or exported assembly's runtime, except the plug-in itself, the SDK and a file
name the plug-in's own package supplies (the package's copy wins). A strong-named sandbox assembly must have the version
the plug-in was compiled against: the .NET Framework host (Windows) binds the reference to that exact version and
rejects the step with "Could not load file or assembly" for another one. This does not apply to the three SDK assemblies
above. The folder is read when the host starts: restart after changing it. A missing folder is
`PLUGIN_SANDBOX_ASSEMBLIES_MISSING`, an unusable file `PLUGIN_SANDBOX_ASSEMBLY_INVALID` and files past the limit
`PLUGIN_SANDBOX_ASSEMBLIES_LIMIT` (warnings).

Paqvilo's `JavaScriptSerializer` reproduces the .NET Framework 4.8 serializer: the JSON it writes and reads (`\/Date(…)\/`
dates, `"R"` numbers, the characters it escapes, single-quoted strings and unquoted names), member order, conversions to
the requested type, and the exception types and messages. It is compared with recorded .NET Framework runs (the
`netfx-json` replay surface).

Both hosts also answer the sandbox's culture data. A probe recorded every culture's number and date formats in the
sandbox (858 cultures); modern .NET's ICU data differs in most of them (`N` writes three decimal digits there, two in the
sandbox) and current Windows releases in about half. The current culture (en-US) and every culture from
`CultureInfo.GetCultureInfo` (by name or LCID) take the sandbox's values. On modern .NET `new CultureInfo(...)` and
`CultureInfo.CreateSpecificCulture` also take its date and time patterns, day and month names. The .NET
Framework reads those from Windows for every new instance. A culture the local data lacks stays unknown, and a name the
local data maps to another culture keeps the local answer.

What a plug-in still sees differently on modern .NET:

- **Not available:** `System.Drawing` images (GDI+ is Windows-only), secondary `AppDomain`s,
  `NetDataContractSerializer`, the Windows registry on non-Windows hosts, compiling code with `CodeDomProvider`,
  `AppDomainSetup.ConfigurationFile` and the 192 and 256-bit blocks of `RijndaelManaged` (modern .NET has AES's 128 only).
- **Number formatting of `double` and `float`:** modern .NET writes the shortest text that reads back
  (`0.3333333333333333`, where the sandbox writes `0.333333333333333`), rounds the exact binary value (`(-0.125).ToString("N2")`
  is `-0.12`, `-0.13` in the sandbox) and keeps the sign of negative zero (`-0`). `decimal` formats as in the sandbox.
- **Number formats of a new culture instance:** `new CultureInfo("fr-FR")` (and `CreateSpecificCulture`) takes its
  number formats from ICU every time (three decimal digits for `N`, other separators); `CultureInfo.GetCultureInfo`
  answers the sandbox's. String comparison and sorting under a culture follow ICU collation (hyphens and apostrophes
  count, `ß` sorts after `ss`).
- **Text of .NET's own exceptions:** for example `"The input string 'abc' was not in a correct format."` where the
  sandbox says `"Input string was not in a correct format."`, and `(Parameter 'value')` instead of a
  `Parameter name:` line. A plug-in that shows `exception.Message` shows the modern text.
- **Environment:** `Encoding.Default` (and `WebClient.Encoding`) is UTF-8. On macOS and Linux time zones use IANA data
  (`FindSystemTimeZoneById` also accepts IANA ids, and display names differ); the Unicode tables are newer;
  `ProtectedData` output cannot be read in the sandbox or the reverse, and `ProtectedMemory` only by the process that
  protected it, whatever the scope. A truncated `ProtectedData` blob can raise another error text than DPAPI's.
- **Cultures:** after a plug-in calls `CultureInfo.ClearCachedData()`, the rest of that execution formats with the local
  culture data; the next execution has the sandbox's again.

For these plug-ins use the default Windows host. It targets .NET Framework 4.7.2, as the sandbox worker does. HTTPS calls use
the operating system's TLS versions (`SecurityProtocol` is `SystemDefault`).

When the assembly cannot run (no SDK, neither .NET Framework nor a .NET 10 SDK, host compilation failure, a type that
cannot load or construct) the step fails with 400 `0x80040224` naming the type and assembly (local wording), its
operation rolls back, and `PLUGIN_CLR_LOAD_FAILED` records the cause. Choose mock or disabled in `/_sim/` to run without
the CLR host.

On Windows the default host starts the locally compiled, unsigned `paqvilo-plugin-host.exe` directly.
With [modern .NET](#choosing-the-plug-in-host), `dotnet` is the process and loads that managed assembly.
Both modes remain subject to application control, including policies that check managed assemblies.
If the system refuses to start the program, Mirage cannot read the prepared host, or a file in the pooled execution
copy is missing or inaccessible, the step fails with 503 `LocalPluginHostUnavailable`. The error names the file.
The local `PLUGIN_CLR_HOST_REFUSED` diagnostic includes its path. A file whose bytes differ from the prepared bytes
still fails with 409 `LocalPluginSourceChanged`.

On a managed Windows computer, check file permissions and ask your administrator to check application control and
antivirus logs for that path. Policy may require an administrator-approved exception for the host. To work without
running uploaded C# code, set [`uploadedAssemblies: placeholder`](#uploaded-assemblies-run-by-default). Pack handlers,
web hooks and explicit step choices still take precedence. An unhandled placeholder does not run the plug-in logic,
and a placeholder custom API main operation supplies no output values of its own.

Mirage starts the C# compiler or `dotnet` when it builds the host. When the system does not start this program, the step
fails with 400 as above. The error names the program, and `PLUGIN_CLR_LOAD_FAILED` records its path.

## Original assembly registration

For an exported step without uploaded bytes, register its exact step id in a trusted external data pack's
`pluginRuntimes`:

| Field                                 | Meaning                                                                                                                                                               |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trust: 'execute-local-assembly'`     | Required opt-in                                                                                                                                                       |
| `root`, `assembly`, `typeName`        | Absolute trusted root, relative DLL path, exact type name                                                                                                             |
| `dependencies`                        | Further relative DLL paths under `root` (at most 100)                                                                                                                 |
| `sdkRoot`, `sdkAssembly`, `cacheRoot` | Externally installed SDK (absolute root, relative DLL) and the absolute snapshot cache                                                                                |
| `timeoutMs`                           | Positive integer; values above the 2-minute default are capped and values below 100 ms are raised to 100                                                              |
| `serviceProfile`                      | Execution-user GUID, evidence and table/operation grants (no portal roles or administrator access)                                                                    |
| `context`                             | Evidence-qualified initiating-user, organization and business-unit GUIDs; optional `executionUserId`, `interfaceVersion` (4 or 7), `operationCreatedOn` with evidence |
| `sdkCallerProfiles`                   | Grants for other `CreateOrganizationService` users on a store without a security model                                                                                |
| `defaultMode`                         | `clr` or `placeholder`                                                                                                                                                |
| `persistentHost`                      | `false` for a fresh host per execution                                                                                                                                |
| `symbols`, `debug`                    | See [debugging](#debug-original-c-in-vs-code)                                                                                                                         |

A custom API main operation uses a descriptor keyed by the exact `customapiid`, with a `typeName` matching its exported
type; its stage-30 OwningExtension comes from the exported internal step, or `context.mainOperationStepId` with
`mainOperationStepEvidence`. Descriptor runtimes are prepared at start and again on every write to a `customapi`,
`plugintype`, `pluginassembly` or `sdkmessageprocessingstep` row. Without a descriptor, an uploaded main operation's
OwningExtension is the exported internal step when there is exactly one, else a local id derived from the custom API id
named "CustomApi '<name>' implementation". A caught fault from a main operation aborts the calling plug-in's transaction
(400 `0x8009000c` after it returns).

### CLR host

- One long-lived host per runtime (all descriptors naming the same files, or one uploaded content), shared by its types,
  steps, messages and depths, so assembly static state survives between executions, as recorded natively. Each
  execution gets its own thread, plug-in instance, configuration and context; a nested Execute enters the same process.
  A plug-in exception keeps the host; a timeout or crash closes it and fails every invocation in flight. A simulator
  closes its hosts on shutdown.
- A fresh host (`persistentHost: false`) is a new process per execution from the verified executable, with a
  per-execution copy of the assembly.
- The host runs in en-US and UTC, as recorded natively. The protocol is UTF-8. SDK, trace and context calls
  from threads the plug-in starts are served; a handle used after its invocation returned has expired.
- Preparation confines and hashes the assembly, SDK, host source and generated host, and hashes them again before
  every start. A call in a running host hashes a file again when its size, times or identity changed. No SDK download runs
  at startup.
- Limits: Depth 12, 16 inside a background workflow job; the deadline (at most 2 minutes); a context over 116.85 MB (measured as the local JSON context)
  fails with 400 `0x80040216` (-2147220970) "Message size exceeded when sending context to Sandbox. Message size: <n>
  Mb". A host that exits mid-invocation fails it with
  `0x8004418d` SandboxWorkerNotAvailable; one that cannot start fails the call with 503 `LocalPluginHostUnavailable`.
  SDK call counts, trace lengths and protocol sizes are not limited; console output is discarded.
- Ownership: a host binds only to the process that created it while it runs (409 `LocalPluginParentUnavailable`
  otherwise) and ends when its owning Node process ends, even abruptly (input pipe closed, kill-on-close job object).
- Trusted original code can access the local machine: this process isolation is **not an untrusted-code sandbox**.

#### Service callbacks during CLR execution

A synchronous step still delays the HTTP write that triggered it. While it waits for its CLR host, Mirage keeps
serving the portal, the token authority and the Organization Web API. The same applies to a queued asynchronous
step, a portal or Organization Web API read and a nested CLR SDK call. For example, a `RetrieveMultiple` step
or a Create step triggered by an SDK `UpsertRequest` can call a loopback service that acquires its own
client-credentials token, calls `WhoAmI` and reads committed rows before responding to the plug-in.
It needs no relay or pre-fetched token.

The service runs as its authenticated caller. When a synchronous CLR step runs at PreOperation or PostOperation
(`mode: 0`, stages 20 and 40), the pending Create and its SDK writes stay private until commit. A throw rolls
them back together. The same isolation applies to a synchronous step triggered by an awaited CLR SDK write.
Use the plug-in's `IOrganizationService` to access the pending rows inside that transaction.

An asynchronous CLR step (`mode: 1`) starts after the triggering row commits. Each SDK request commits
independently before control returns to the plug-in. A service called immediately after `Create` or `Update`
can read that row through the Web API while the job is still In Progress (20). A later exception leaves those
writes committed and records Failed (31). A retry also retains earlier writes, so account for them before
repeating a side effect. A successful run records Succeeded (30) unless the step deletes successful jobs.

An independent write can commit during the wait. This covers single records, a `$batch` and its change sets, bulk
messages such as `CreateMultiple`, `ExecuteTransaction` and other messages over SOAP, custom APIs, and portal
`/_api` writes. Mirage drains those writes before publishing the waiting transaction. A callback write survives a
plug-in exception or sandbox timeout. An autonumber is given out once: both sides take their numbers from one sequence.

An update or delete of a row that the waiting transaction updates or deletes waits until that transaction has ended, as a
[Dataverse transaction keeps the lock of a row](https://learn.microsoft.com/power-apps/developer/data-platform/scalable-customization-design/database-transactions).
Then it runs on the row as it is left, so two overlapping requests of a page both succeed. A version is compared only when
the request sends `If-Match`, after the wait. After 120 seconds the waiting request fails with status 500 and the platform's
`0x80044151` "SQL timeout expired".

This holds for every message that changes a stored row, whichever way it writes: when its changes are ready to commit, a row
that the waiting transaction has changed makes it wait, and it then starts again. Rows of elastic tables count as well. A
message that only adds rows, changes definitions or settings, or leaves its work to a background job does not wait.

A request that is made for the waiting transaction never waits for it. It is answered at once and its change stays, and the
waiting writer then fails with HTTP 409. Mirage takes a request for one of these:

- It has the correlation id of the step in `x-ms-correlation-request-id`. A web hook gets that id in the same header, a
  plug-in in `CorrelationId` of its context.
- It arrives while the transaction waits for a web hook, or for a service that a flow run inside the transaction calls.
  Such a service can call back without the id, so every client counts as the service then, except a page in a browser
  (a request with `Sec-Fetch-Site` or `Origin`, also through the development server of a code app) and a request that began
  before the call. All parts of a `$batch` begin with the batch.

A CLR step can call any service without Mirage knowing it. So a service that writes a row of the CLR step that waits for it
must send the correlation id, or the two wait for each other until the step or its HTTP client times out.

The rest is a local conflict model. The waiting writer fails with HTTP 409 when both sides change the same setting, or when
the other request changes the row in a way that cannot wait: from inside its own plug-in step or cascade, in a change set
whose earlier part had a waiting step, or in a message that cannot start again because a plug-in step or a handler of the
project has run and that edits the row without the store's own write methods.

The service can also write to the local [Azure Storage and Service Bus endpoints](azure-sdk-endpoints.md#state) during the
wait. These writes are no part of the Dataverse transaction: they commit at once and stay when the step fails.

A callback that needs a synchronous Create's new row should run after commit. Administration writes and
background jobs still take the ordinary host change queue and wait for the step. Direct synchronous SDK entry
points from JavaScript still use the blocking CLR bridge.

#### CLR plug-in HTTP

The default `HttpClient` and `HttpWebRequest` transports in a CLR host allow HTTP(S) to `127.0.0.0/8`, `[::1]` and
`localhost`. A direct request to another host raises `InvalidOperationException` before connecting. HTTP libraries may
wrap the exception. `PLUGIN_CLR_OUTBOUND_DENIED` identifies the step, scheme, host and path without credentials,
query or fragment. This local guard applies to uploaded and descriptor-based assemblies. Registered service endpoints
and web hooks retain their [own delivery rules](#webhooks).

`paqvilo mirage inspect` shows beforehand where this can matter. An information finding `PLUGIN_ASSEMBLY_HTTP_REFERENCE`
names each registered assembly that refers to `HttpClient`, `HttpMessageInvoker`, `WebRequest`, `HttpWebRequest` or
`WebClient`, with its `httpTypes` and the `stepIds` of the assembly. It is a hint: Mirage reads only the list of types
that the assembly refers to, not its code. The call can sit in a branch that never runs or in a type that no step uses, and
a call through another library is not found.

Use `pluginOutbound` in the catalogue's `mirage` mapping or at the top of the project file to send a fixed URL to
an independent loopback stand-in. Only loopback is supported. Both `allow: loopback` (the default) and
`mode: loopback` select it.

```yaml
pluginOutbound:
  allow: loopback
  rewrites:
    - from: https://identity.invalid/
      to: http://127.0.0.1:8181/
```

The first matching external HTTP(S) prefix wins. Use a trailing slash for each path prefix and omit credentials, queries and
fragments. The destination must be loopback. In this example a POST to `/tenant/oauth2/v2.0/token` keeps its path,
query and form body. The stand-in receives request credentials, so use only local test credentials.

A destination that starts with `${origin}/` names the runtime's own origin, also when `port: 0` assigns it. A plug-in can
then call a [pack endpoint](data-packs.md#endpoints-operators-and-shell-conventions) of the same runtime:

```yaml
pluginOutbound:
  rewrites:
    - from: https://functions.invalid/
      to: ${origin}/__sim/hook/
environmentVariables:
  contoso_ServiceUrl: ${origin}/__sim/hook/
```

`environmentVariables` of the project, of `createSimulator`, of a persona context and the `EnvironmentVariables` of a
[deployment profile](deployment-profiles.md) file accept `${origin}` anywhere in a value. Mirage resolves it at each start, before it writes the variable rows. Portals that share an organization use the
first portal's origin. A persona instance uses its own. In a companion service, `${origin}` names
[the service](data-packs.md#companion-services) instead.

With the Organization Web API enabled, `entraAuthority: local` adds a final rewrite from
`https://login.microsoftonline.com/` to the current local authority, including its assigned port. Use the local
tenant ID and development credentials. Explicit rewrites take precedence.

To attach a service after startup, read `config.pluginOutbound` from `GET /_sim/api/state?summary=1`, then send
`PATCH /_sim/api/config` with the administration CSRF header and JSON such as
`{"pluginOutbound":{"mode":"loopback","rewrites":[{"from":"https://identity.invalid/","to":"http://127.0.0.1:8181/"}]}}`.
This replaces the entire policy for subsequent invocations, including pooled workers. `${origin}/` works here too, and
the state shows the resolved URL. Invalid targets return HTTP 400 and leave the prior policy intact. Send the previous
object to restore it, `{"pluginOutbound":{"rewrites":[]}}` to clear all rewrites or `{"pluginOutbound":null}` to restore
startup settings. These changes last until shutdown. Mirage excludes `DOTNET_STARTUP_HOOKS` and HTTP proxy overrides
from its internal SDK and compiler commands. A plug-in host inherits the caller's environment. On .NET Framework it does
not get `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY`: the Azure SDK would set such a proxy as its own.

Modern .NET applies the policy when the HTTP handler starts a request, whatever proxy the plug-in sets.

Windows .NET Framework applies it in two places:

- The default proxy decision checks the destination and applies the rewrites. For a mapped request the original `Uri`
  instance can reflect the new destination. Use a new URI for each request.
- The connection of every `HttpClient`, `HttpWebRequest` and `WebClient` request is checked before a name is resolved. This
  covers a plug-in that sets its own proxy or none (`UseProxy = false`, `Proxy = null`).

These cases differ on Framework when the plug-in does not use the default proxy:

- Rewrites do not apply. A mapped request without a proxy is refused.
- With a custom proxy the check sees the address of the proxy. A proxy on another host is refused, and the diagnostic
  names the proxy. A proxy on loopback is allowed, and Mirage does not see where it forwards the request.
- The diagnostic names the scheme and host without the path.

Framework allows every address it identifies as loopback, including the host name `loopback`.

These checks cover the standard transports of trusted code. Raw sockets and handlers with their own transport, such as
`WinHttpHandler`, are not checked. Use OS-level network isolation when required.

A companion service can use the same check and rewrites with [`outbound: loopback-only`](data-packs.md#outbound-guard).

### Bypass and business-logic ownership

SDK requests may set `BypassCustomPluginExecution` (boolean), `BypassBusinessLogicExecution` (`CustomSync`,
`CustomAsync`, or both) or `BypassBusinessLogicExecutionStepIds` (comma-separated step GUIDs); HTTP
[headers](dataverse-api.md#headers) and SOAP parameters behave the same. The run-as user needs `prvBypassCustomPlugins`
for the first and `prvBypassCustomBusinessLogic` for the others (System Administrator only); on a store without a
security model the profile lists them in `privileges` with evidence. `BypassCustomPluginExecution` and `CustomSync` skip
synchronous steps only; asynchronous steps still run. Choices apply to that operation; nested SDK operations need their
own. They do not grant row access or skip a custom API main operation. The step-id limit is three, or the export's
`OrgDbOrgSettings` `BypassBusinessLogicExecutionStepIdsLimit`.

Bypass keeps an extension classified as `system` or `microsoft`:
`observed.businessLogicOwnership[componentGuid] = { kind }` for a step, workflow or expression.
Customization level, namespaces and publisher names do not establish ownership; unclassified trusted adapters are
treated as custom and report `PLUGIN_BYPASS_OWNERSHIP_UNKNOWN`; the capability registry lists source step
classifications under `source-plugin-bypass-ownership`. The `ismanaged=true` plus `customizationlevel=0` edit
guard (`0x8004419a`) is a separate local contract and not ownership proof.

## Custom APIs and Dataverse Functions

- A custom API runs stages 10/20/40 around its main operation for HTTP and synchronous SDK callers alike. A named
  original main plug-in without a trusted or uploaded implementation fails explicitly; an API naming no implementation
  returns default outputs. A JavaScript main operation, provider or Power Fx adapter that answers a promise works for
  Web API and SOAP calls, but a synchronous SDK call from a plug-in refuses it with 501
  `SdkAsyncPreOperationUnsupported`.
- `InputParameters` holds every declared parameter of a custom API, for Web API and SOAP callers and in .NET and
  JavaScript plug-ins, as recorded. An optional one that the caller leaves out has the default of its type: `0` for
  `Integer`, `Decimal` and `Float`, `false`, `Guid.Empty`, or `DateTime.MinValue` of an unspecified kind. A `String`,
  `Entity`, `EntityCollection`, `EntityReference`, `Money`, `Picklist` or `StringArray` is present with `null`. So
  `InputParameters.Contains` is true for each of them: test the value. A parameter sent as `null` is the same. A Web API
  call that sends an `EntityCollection` without rows (`[]`) answers 400 `0x80040216` "Custom state is not set for entity
  type crmbaseentity.", as recorded; leave the parameter out instead. Over SOAP a collection without rows is accepted
  with its `EntityName`. When the request names no table, the name comes from the first row; without a row it answers
  `0x80040203` "Required member 'EntityName' missing for field '…'" (recorded on 2026-12-24 in two runs). The optional
  arguments of a custom process action follow the same rule, recorded for its steps in stages 20 and 40.
- **Custom process actions.** An activated workflow definition of category 3 is a message named
  `<publisher prefix>_<UniqueName>`. It is bound to its `PrimaryEntity`, or unbound for `none`, and runs stages 10/20/40
  and asynchronous steps for Web API calls, the flow actions `PerformBoundAction` and `PerformUnboundAction`, SOAP and
  the SDK `Execute`. Its parameters and response properties are the arguments declared in its XAML; without XAML it has
  none. The designer steps in the XAML are the main operation. They run as the calling user, inside the transaction,
  when every step is in the interpreted subset of classic workflows and none waits; steps read and set the arguments by
  name. An `EntityReference` argument takes the row as the Web API names it (`@odata.type` with its key column or an
  alternate key, or `@odata.id`) and answers as described in [Custom APIs](dataverse-api.md#custom-apis). The
  designer's Assign Value step sets an output of the types `EntityReference`, `String`, `Boolean`, `Integer`,
  `DateTime` and `Decimal`, from an argument, a literal or a column of the row an `EntityReference` argument names. A
  text output without a text answers 400 `0x80040265` "Object reference not set to an instance of an object.", and an
  input row that does not exist "Entity 'x_item' With Id = <id> Does Not Exist". When one step is outside the subset, no
  step runs and the call reports `CUSTOM_PROCESS_ACTION_STEPS_SKIPPED` with the reason. The same holds for a step that
  uses an `Entity` or `EntityCollection` argument, and for a custom workflow activity in an unbound action. A pack `customApis` handler of the
  message name replaces the main operation. An SDK call that runs synchronously, such as one from a plug-in on a
  synchronous SDK write, runs the steps too. It leaves them out, with the same diagnostic, when a step sends an e-mail or
  starts a real-time child workflow that a pack handler runs, because those cannot finish before the call returns. An
  action with "Enable rollback" switched off still rolls back here. A draft or unknown action answers 404 `0x80060888`.
- **Dataverse Functions.** A custom API whose `fxexpressionid` names an `fxexpression` row evaluates its expression with
  the core Power Fx engine ([Power Fx](canvas-apps.md#power-fx)); inputs are named values and the result record fills
  the response. It reads and writes tables (`Filter`, `LookUp`, `Collect`, `Patch`, `Remove`, `CountRows`, `Sort`) as
  the calling user, with privileges, row access and column security, as one unit: an error after a write leaves no row.
  An `Error(...)` or formula error answers 400 `0x80040265` with its message; a refused write (also inside `ForAll`)
  answers that refusal's envelope. Without the Power Fx engine both answer 501 `PowerFxEvaluatorMissing`.
- **Low-code plug-ins.** An `fxexpression` with a message and a table that no custom API names runs before the write as
  the calling user: `Set(ThisRecord.column, value)` or `Set(column, value)` changes any column of the row; a secured
  column the caller may not write refuses the write (403 `0x8004f502` on create, `0x8004f507` on update); `Error(...)`
  refuses it with its message.
- **Main plug-in in source.** `<plugintypeid>` of `customapis/<name>/customapi.xml` names the plug-in type, which may come
  from any selected Solution. An export writes a nested `<plugintypeexportkey>`, which is the id of the type (see **Export key** for a package). A nested
  `<plugintypeid>` ([Learn](https://learn.microsoft.com/power-apps/developer/data-platform/create-custom-api-solution))
  wins over the key, and the id as the element's own text works too, as recorded. Without the element, or with an empty
  one, the custom API has no main plug-in and answers 200 with empty outputs. An empty `<plugintypeexportkey>` is read the
  same way; this is a deliberate difference, because Dataverse binds such a custom API to an unrelated plug-in type. When
  no Solution holds the named type, `CUSTOM_API_PLUGIN_TYPE_UNKNOWN` names the custom API and the reference in `inspect`,
  the bootstrap report and the runtime's diagnostics, unless a data pack supplies the `plugintype` row or a `customApis`
  handler.
- **Export key.** `plugintypeexportkey` of a `plugintype` row equals `plugintypeid`. A value sent on create or by an update
  is ignored. A type in a plug-in package has a key of 64 upper-case hexadecimal digits instead, which stays the same when
  the package is deleted and uploaded again, recorded on 2026-12-23 in three uploads. How Dataverse computes it is not
  known. Mirage gives such a type a key of the same form with a value of its own, so a key copied from Dataverse does not
  match it: name the type by its id in `customapi.xml`.
- **Source layout.** `fxexpressions/<uniquename>/fxexpression.xml` (root `<fxexpression uniquename="...">` with
  `fxexpressionid`, `name`, `expression`, `context`, `parameters`, `messagename`, `entitylogicalname`, `statecode`
  children); `customapi.xml` names it with `<fxexpressionid>` as id text, a nested id, or a nested `<uniquename>`. An
  expression without an id gets a stable one from its unique name. Changing the folder refreshes the running simulator.
- **Delegation.** Formula table queries delegate to the store when every predicate is delegable: column comparisons
  (also through `Upper`, `Lower`, `Left`, `Mid`, `Right`, `Replace`, `Substitute` of a text column), `And`/`Or`/`Not`,
  `IsBlank`, `StartsWith`, `in`, `Sort`/`SortByColumns`, `First`, `LookUp`, `CountRows`, `CountIf`, and
  `Sum`/`Min`/`Max`/`Average` of a number column. `Now()`/`Today()` comparisons and currency columns are not delegated.
  Other predicates read the first 500 rows (`host.dataRowLimit`) and report `POWERFX_DELEGATION` naming the table,
  operation, limit and whether rows were cut.

## Trace log

Handlers and CLR runs write `plugintracelog` rows according to `organization.plugintracelogsetting` (0 off, 1
exceptions, 2 all); the platform setting `PluginTraceLogSetting` wins over the row. As recorded natively, `messageblock` joins trace lines with CRLF and keeps the last 10240
characters; `typename` is assembly-qualified; `configuration` and `secureconfiguration` are the step's; `requestid` is
the context's; `performanceconstructorduration` is 0; `exceptiondetails` is empty after success and names the
`OrganizationServiceFault` after a failed run of a synchronous step (recorded for Create). After another exception than
`InvalidPluginExecutionException` the row of an asynchronous step has the message alone, which is not recorded. Trace rows survive failed business transactions
and SDK savepoint rollbacks; nothing else does. If saving the trace also fails, both errors are reported in an
`AggregateError` whose cause is the business rejection. Trace cleanup is not modelled.

## Execution boundaries

| Area                    | Implemented locally                                                                                           | Limits                                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Registration            | Solution discovery, mutable rows, packages, custom API and process action messages, native validation codes   | Standard tables without a recorded filter set use the custom-table template; secure configuration of imported steps is null               |
| Write and read pipeline | Stages 10/20/40, internal stages 25 and 50 where recorded, bulk lanes, named messages                         | Unexported platform handlers and unrecorded internal stages are absent; permission-query rewriting is a local model                       |
| Context                 | Typed inputs, outputs, shared variables, images, formatted values, complete ParentContext, Depth, correlation | Locally generated ids and timestamps differ; image attribute order follows the stored row; equal-rank order follows step id               |
| SDK                     | CRUD, reads, relationships, bulk, typed queries, ExecuteMultiple/Transaction, metadata reads, custom APIs     | Unsupported messages, query facets and value types fail with `LocalPluginSdkUnsupported`; fault codes without a capture use the Web API's |
| Asynchronous            | Durable committed jobs, retry, cancellation, restart recovery                                                 | No cloud scheduling, service protection or back-off timing; fixed start delay                                                             |
| Runtime                 | Original CLR on Windows .NET Framework or .NET 10+, uploaded content by default, debugging in VS Code         | Not a security sandbox; flow Recurrence triggers run on the local scheduler ([operations](operations.md#execution-boundary))              |

A passing local pipeline does not prove native parity: native system logic absent from the export (currency validation,
server-side extensions) stays absent. Facts marked "as recorded natively" are `observation` evidence; only replay
cases built from two or more captures are `parity` ([test kinds](../../docs/test-kinds.md)). Private native evidence
stays in the owning project.

## Debug original C# in VS Code

Use the Microsoft **C#** extension (`ms-dotnettools.csharp`) and a Debug build with portable symbols
(`<DebugType>portable</DebugType>`). For modern .NET on any platform use `"type": "coreclr"`.
For the default Windows x64 .NET Framework host, Microsoft's
[desktop CLR debugger](https://github.com/dotnet/vscode-csharp/blob/main/docs/debugger/Desktop-.NET-Framework.md) uses
`"type": "clr"` and requires portable PDBs. Extend the trusted descriptor for the exact exported step:

```js
{
  // Existing trust, root, assembly, SDK, identity and backend profile fields stay required.
  defaultMode: 'clr',
  assembly: 'bin/Debug/net462/Example.Plugins.dll',
  symbols: ['bin/Debug/net462/Example.Plugins.pdb'],
  debug: true,
}
```

`symbols` lists PDBs relative to the assembly's trusted root (dependencies may add theirs); `debug: true` requires the
assembly's PDB. They are snapshotted and checked with the DLL on every execution. Descriptors naming the same files
share one symbol set and host.

1. Start Mirage with the project's `mirage dev` command. `defaultMode: 'clr'` selects original execution for that step
   on every start, dry run included; a `/_sim/` choice still wins, and **Use source default** restores the descriptor's.
2. Set breakpoints (constructors included) and trigger the operation. The terminal prints the owned
   `paqvilo-plugin-host.exe` PID (a `dotnet` process on modern .NET). The host waits for a managed debugger before
   constructing the plug-in. Its command line ends with `--label <project folder>@<runtime port>`.
3. Run the launch configuration `<Project>: Mirage plug-in: attach .NET Framework`, or `attach .NET (macOS, Linux)`
   for modern .NET including Windows (generated by `paqvilo init`, or `paqvilo init --refresh-editor` in an existing project) and pick that PID.
4. Inspect locals, `InputParameters`, images, `SharedVariables` and outputs. SDK requests still pass through the
   organization pipeline; the request stays pending while paused.
5. To rebuild, stop Mirage, build, start again and attach to the new PID. A changed DLL or PDB is refused by a prepared
   runtime, so stale bytes never run.

Debug mode gives the invocation a 30-minute deadline instead of the 2-minute one. The other descriptors that share its
host get the same deadline, because a breakpoint stops the whole host. Turn debug mode off for timing and parity checks.
All identity, privilege, transaction, integrity, depth and ownership checks stay on. Closing Mirage ends a host waiting
for the debugger.

### Daily edit, build and debug loop

Point the descriptor's `root`, `assembly` and `symbols` at your project's Debug output; Mirage snapshots those bytes at
start, so no deployment, profiler capture or manual copying is needed. Then for each change:

1. Edit and save the C# source.
2. Stop the dev task (Ctrl+C) and any remaining runtime with `paqvilo mirage stop --project ./mirage.project.yml`, then
   `dotnet build ./plugins/Example.Plugins.csproj -c Debug`. Stop if the build fails. With `pluginAssemblyBuilds`, use
   `paqvilo mirage plugins build --configuration Debug` instead, or make it a start command.
3. Run `mirage dev` again, trigger the operation and attach to the new PID.
4. Break in the changed code, continue and check the result in the app or API.

Put stop, build and dev in one npm script joined with `&&` so a failed build cannot start stale output; editor refresh
generates tasks for project npm scripts. Hot reload is not supported.

Microsoft's [Plug-in
Profiler](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/tutorial-debug-plug-in) replays a
captured remote context instead; a local breakpoint debugs the loaded assembly but does not prove native pipeline
parity.

## Configure source facts

PAC can export an SDK message id without its name. Create, Update, Delete, Retrieve and RetrieveMultiple ids are
platform constants; for other messages add `observed.sdkMessages` entries with the exact id and name. Mirage
does not guess a message from a step label. Map an exported type name to C# source with `observed.pluginSources`, in the
site's `mirage.observed` (catalogue) or the portal's `observed` (project manifest):

```yaml
observed:
  pluginSources:
    Vendor.Plugins.CustomerRules:
      path: components/Plugins/CustomerRules.cs
```

Each `path` resolves inside the entry's trusted `root`. Without `root` it is the catalogue's `sourceRoot` (catalogue)
or the project file's folder (project). A deployment profile that changes only the `path` keeps the `root` of the profile it
extends, or of the site. A relative `root` resolves against the same folder, and `mirage init` writes
the catalogue's roots relative to the generated project file. The path must be a relative regular `.cs` file of at most
1 MiB, without `.`, `..`, `bin`, `obj`, `node_modules`, `.git` or `.paqvilo` segments; an unresolved mapping reports
`PLUGIN_SOURCE_UNRESOLVED`.

## Model a write

A mock response body changes submitted values during stage 10 or 20, or rejects the write:

```json
{ "target": { "displayname": "Normalized value" } }
```

```json
{ "error": { "message": "The supplied value is invalid." } }
```

Project packs register `pluginSteps` handlers by exact step id, or `pluginTypes` handlers by type name (see
[project extensions](../../docs/project-extensions.md)). A synchronous handler receives `step`, `entity`, `operation`,
`stage`, `target`, `record`, `previous`, `preImage`, `postImage`, `identity`, `changedAttributes`, `sharedVariables`,
`context`, `trace(text)` and `reject(message)`, and returns `{ target: {...} }` to patch. Context records are clones;
`sharedVariables` is the operation's live collection, seen by later JavaScript and CLR steps. A handler that returns a
promise, or a result the pipeline cannot use, fails the write and rolls it back like the handler's own exception: 400
`0x80040224` for a step-id handler, `0x80040265` for a plug-in type handler. A promise answers "Plugin handlers must
return synchronously." (`LocalPluginAsyncHandler` for local callers). Stage 40 patches reach later steps but not the
saved row; Delete patches are refused. Completed or timed-out handler continuations cannot touch the store again.

A handler writes other rows through `service`, an organization service running as the step's `UserId` (its impersonating
user, else the calling user), or `organizationService(userId)` (`null` is SYSTEM): `create(table, values)` answers the
new id, `update(table, id, values)`, `remove(table, id)`, `retrieve(table, id)` answers the row and `fetch(fetchXml)`
the rows. Values are store records (a lookup is `{ id, logical_name }`). File and image columns have their own calls:
`uploadFile(table, id, column, fileName, bytes, { contentType })` stores a Buffer or `Uint8Array`, `downloadFile(table,
id, column)` answers `{ fileName, contentType, bytes }` or `null` for an empty column, and `deleteFile(table, id,
column)` clears it. A file column among the values of `create` and `update` is ignored, as for a CLR plug-in. The Web API
then reads the file as usual (`<column>/$value`, `<column>_name`). An upload passes the
checks of a Web API upload: size, blocked extension, image format, table privilege and column security. The bytes move
to the [storage provider](storage-providers.md) after the commit. A download of bytes that a pack provider without
`readSync` holds fails with `SdkFileDownloadUnsupported`. Each call is one SDK request, as from a CLR
plug-in: the run-as user's security roles authorize it (`0x80040220` without the privilege; SYSTEM is not checked), and
it runs the record pipeline, including declarative rules, synchronous steps and asynchronous jobs one level deeper. A
synchronous handler's writes join the triggering transaction and roll back with it. An asynchronous handler runs from
its System Job after the triggering write has committed, outside any transaction: each request stands alone, and a throw
fails the job while the triggering row and completed requests stay. The job waits `asyncStartDelayMs`; tests drive it
with a manual scheduler (`runDue()`, `advance(ms)`) and `settle()`. The service needs an organization and is closed once
the handler returns (`LocalPluginExecutionExpired`). A portal request's steps and jobs run as the site's host
application user (created before the first portal write, see Portal context), so `service` writes as that user.

An asynchronous handler also receives `defer(delayMs, data)` (0 to 600000 ms, at most 10 per run) to model work an
external service finishes after the step, such as a copy that completes a minute later. Each call stages another job of
the same step that may start `delayMs` after this run ends on the store clock. The job is staged only when this run
succeeds. It runs the same handler with `deferred: { delayMs, data }` and the triggering `record` snapshot, so the
handler reads current rows through its service. A follow-up is a local model: native Dataverse has no System Job of
the step for it. It persists, resumes after a restart and fails on its own, like any job.

On a Power Pages basic form a `reject(message)` or `InvalidPluginExecutionException` shows the plug-in message to a
signed-in contact, also when `Site/EnableCustomPluginError` is absent or `false` ([forms and
lists](forms-lists-parity.md) has the recordings and the cases that are not recorded). The
[demo plug-in project](../../examples/project/components/DataversePlugins/README.md) has C# sources, exported
registrations and matching local models; compare a model with authorized live execution through
[project tests](data-packs.md).

## Read query registration

An explicitly unfiltered synchronous `RetrieveMultiple` step (an exported empty filter, explicit `none`, or a project's
native null-filter witness) observes every supported queried table, with the actual table as `PrimaryEntityName`.
Missing and unresolved filters stay unsupported. Null-filter steps on Create, bulk messages and asynchronous
RetrieveMultiple use the affected table and record.

- SDK QueryExpression paging and count controls keep the authored QueryBase in every stage. Totals are computed only
  when `PagingInfo.ReturnTotalRecordCount` is set; otherwise `-1`. Fetch `count`/`countcolumn` aliases are Int32.
- Internal SDK FetchExpression stays FetchExpression, and QueryExpression keeps its typed LinkEntity tree. Portal Fetch
  reads apply the modelled permission compiler before observers. Linked execution uses the local FetchXML evaluator with
  typed `AliasedValue` results.
- A trusted PreOperation reducer may remove redundant generated permission joins while keeping their bindings; the
  runtime then re-derives join privileges. Authored join removal, new joins and retargeted bindings need their own
  adapter.
- `context.operationCreatedOn` (canonical UTC, up to seven fractional digits, with `operationCreatedOnEvidence`) sets a
  replay's framework operation time; otherwise the runtime clock is used.

## Local registration comparison

```js
import { comparePluginRegistrations, parsePluginDocument } from 'paqvilo/mirage/fixtures';

const report = comparePluginRegistrations(parsePluginDocument(beforeXml), parsePluginDocument(afterXml));
```

Pass two inventories: `importSolutionPlugins(selectedLayers)` results, or `parsePluginDocument(xml)` results for single
exports (both exported from the same entry). The report lists `added`, `removed`, `changed` (with per-field `before` and
`after`), `unchanged` counts, `diagnostics` and `complete`. Stable GUIDs identify assemblies, types and steps; added,
removed and changed facts include execution mode, stage, rank, table, message, filtering attributes and image alias,
type, message property and attributes. Attribute order and GUID case are ignored. Duplicate or missing identities are
diagnostics with `complete: false`; nothing is matched by friendly name. Configuration, secure configuration and
assembly content are never copied into the result. This compares exported definitions, not deployed organizations.
