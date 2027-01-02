# Local setup workspace

```sh
npx --no-install paqvilo setup --open
```

In a generated project or the demo, `npm run configure` does the same.

`paqvilo setup` serves the local `/_setup/` workspace: a browser editor for the [configuration](configuration.md). It
works before exports exist and with missing or invalid configuration, and never falls back to the toolkit's bundled
catalogue. `paqvilo lense setup` and `paqvilo mirage setup` are aliases.

| Option             | Effect                                                                               |
| ------------------ | ------------------------------------------------------------------------------------ |
| `--config <file>`  | Shared catalogue to edit (default `./paqvilo.config.yml`)                            |
| `--project <file>` | Standalone Mirage project file instead of a catalogue                                |
| `--port <n>`       | Loopback port; a free port is chosen when omitted                                    |
| `--open`           | Open the workspace in the browser                                                    |
| `--json`           | Print `schemaVersion`, `ok`, `url` and `config` as JSON (`project` with `--project`) |

`--config` and `--project` are alternatives: giving both fails and names them. Commands the page shows are built for the
folder it serves: an npm script only when the project's `package.json` defines that same command, otherwise
`npx --no-install paqvilo …` in a project that depends on paqvilo and `npx paqvilo …` elsewhere.

**Ctrl+C** stops only the setup server. In an interactive terminal, `lense dev`, `mirage dev` and `mirage start`
open setup if the requested catalogue is missing and you haven't supplied `--project` or `--json`. Save, stop setup
and rerun the command. Outside an interactive terminal, a missing catalogue causes startup to fail.
`mirage start --json` reports `CONFIG_NOT_FOUND`. The interactive `dev` commands reject `--json` for startup.

Setup configures; [`/_sim/`](../mirage/docs/sim-administration.md) manages a running preview. Both share one shell with
an **Areas** switch. Setup does not install packages or browsers ([getting started](getting-started.md)), deploy,
synchronize, run PAC, read live references, execute data packs or authorize live writes.

## Quick setup

The page opens on **Quick setup**. Start without exports by choosing **Dataverse Web API**. This gives you
a local organization and simulator. Add your website or app later with **Change** beside **What you want to run**.
Use **All settings** for the full [journey](#journey). The browser remembers your choice.

| Step                 | What it does                                                                                                                                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What you want to run | Any combination of a Power Pages website, model-driven apps, canvas apps and the Dataverse Web API. The choice sets the runtime kind and the `dataverse.enabled`, `modelDriven.enabled` and `canvas.enabled` switches. |
| Your exported files  | Choose a website export and Solution folders or browse for them. Quick setup requires a Solution for model-driven or canvas apps running without a website.                                                            |
| Data (optional)      | Choose a starting data set and how to keep changes. Available data sets appear once the preview runs.                                                                                                                  |
| Run it               | Start, restart and stop the preview; open the website, apps, canvas apps and simulator. A failed start shows its reason and links the startup log.                                                                     |
| Check                | Findings in plain words with the step that fixes them and, while the preview runs, what is ready, what runs as a local stand-in and what is missing.                                                                   |

**Create project** starts in dry-run mode. A Solution without an app suggests the Web API. A folder containing
both site components and a Solution can supply both the website and its tables. Setup recognizes unpacked XML
Solutions (`Other/Solution.xml`) and YAML repositories (`solutions/<name>/solution.yml`).

Setup searches the settings folder and the configured `sourceRoot` for exports up to four levels deep,
checking at most 4,000 folders. For separate checkouts, set **Folder that export paths start from** to their
common parent or browse to the individual folders. The search skips dot folders, `node_modules` and common
build outputs. Setup offers `pack.mjs` modules from the settings folder tree. Select only modules you trust.
The preview can execute their code.

- In a catalogue, each selected website gets a separate site and local port. Select a project before editing
  its files. Clear inherited Solutions to override the defaults for that site. An empty list allows Mirage
  to [discover sibling Solution repositories](../mirage/docs/bootstrap-and-sources.md).
- A standalone project (`--project`) groups websites in one file. Quick setup edits the website named by
  `defaultPortal`, initially the first website. The Solution list is shared. Use **All settings → Exported files**
  to edit other websites or put the Solution folders in a particular order.
- In both formats, Quick setup keeps the order of existing Solution folders and appends new choices.
  [Layer order](../mirage/docs/bootstrap-and-sources.md) defaults to dependency order, with independent
  Solutions in the listed order. Set `solutionOrder: explicit` to use only the listed order at runtime.

To save record changes to project files, check that a data module provides a writable file for each table you
intend to change. A table without a file target can reject a write. See [simulation levels](../mirage/docs/simulation-levels.md).
Preview controls use the saved settings. **Restart** preserves an owned preview's startup profile and explicit
Dataverse listener flags. A preview that recorded no flags (1.0.0 and earlier) is not restarted: use **Stop** and
**Start** once, or start it again from the CLI to repeat a port override. Removing the active startup profile blocks the
restart before the preview stops. Use **Stop** and **Start** separately to switch back to the site's defaults.

Setup starts and stops only local Mirage previews the toolkit owns, through `paqvilo mirage start|stop` in a detached
runner (`.paqvilo/setup/preview-operation.json` records the last operation). A preview started from a terminal is shown
with the command to restart it there. A Lense preview is never started, stopped or contacted from setup.
A start can take as long as its `preStart` commands need; the
[time limit of a start](configuration.md#start-commands-and-limits) does not count them. **Cancel start** ends a running
start, its `preStart` command and the runtime it began. A stop that takes longer than three minutes is shown as failed,
while the preview still finishes its work and ends.
One operation runs at a time for all projects and settings files in a folder. The page of another project names the one
that is starting and waits for it; only the page of its own project and settings file offers **Cancel start**.

On Windows, you can paste a folder from **Copy as path** into the folder fields; its quotes are removed.

When a setting that the preview loaded is changed later, in any layer, the page asks for a restart. The origin of its
environment counts too, and so does another default environment when the preview was started without one. A change that
leaves every setting acting as before, such as another name for a parent profile, does not. Nor does a change of `browser`
or of a startup profile that the preview was not started with: Mirage reads neither.

## Journey

**All settings** is one guided page: a status strip, the system map, and nine stages. Each stage is `done`, `next`,
`blocked` or `optional`, derived from the findings and the configuration.

In settings tables, filtering or paging keeps your unsaved edits. The draft count includes hidden rows.
Clear the filter or return to the original page to continue editing.

| Stage                 | Required                       | Holds                                                                                                                      |
| --------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Project               | yes                            | The settings file; four example templates with invented names and `example.test` origins, all dry run                      |
| What to run           | yes                            | Runtime kind and switches, local port, Web API port, first model-driven app, what happens to changed records               |
| Exported files        | yes                            | Website export, Solution folders, `canvas.sources`, `modelDriven.clientSources`, `deploymentProfiles`, `codeApps`          |
| Sample data           | no                             | Data pack modules (a path, or `id \| path`), starting data and when it loads                                               |
| Live environments     | when a site serves Power Pages | Lense origins, first page, route mappings, scope. A placeholder origin alone leaves the stage optional                     |
| Test people & sign-in | no                             | How many test people sign in side by side (`personaContexts`) and the local sign-in                                        |
| Outside services      | no                             | Connections, storage, messaging and declared services                                                                      |
| Web API access        | no                             | Dataverse API users and app registrations                                                                                  |
| Start & check         | yes                            | Preview controls and on-demand preflight (ids or globs, optionally strict). Done when the running preview matches the file |

A key without a dedicated form appears in the **More settings** editor of its stage as a guided control or a YAML
snippet validated on save. `secrets`, `connections` and `dataverse.applications` accept references only; their values
are redacted in the guided view. The document editor edits every setting and can repair invalid YAML.

A value with keys inside it, such as `observed`, `environments` or `sourceProfiles`, is one YAML box; its (i) links the
page that lists those keys, for example [observed platform behaviour](configuration.md#observed-platform-behaviour).

The sites of a [shared organization](../mirage/docs/toolkit-integration.md#shared-organizations) keep their Solutions,
data modules, simulation, Web API and outside services under `organizations.<name>`. Their forms say so and a save of
such a key on the site is refused. Edit `organizations` under **What to run > More settings**, or, when it holds secrets
or connections, in **Settings file**.

## Configure through the page

- **Layers.** The shared layer is the team catalogue; the personal layer is the ignored `paqvilo.config.local.yml`.
  Precedence is unchanged ([configuration](configuration.md#select-a-catalogue)). The page shows effective shell and
  `.env` choices without exposing `.env` contents or discovery records, and does not edit them. In a catalogue session,
  each `sites.<id>.mirage.project` file inside the catalogue folder is a further layer, `project:<site>`. A project
  file's [local file](configuration.md#personal-project-settings) is applied and named, but edited outside the page.
- **One file per value.** A **More settings** row shows and saves only what the file under **Save to** (or a linked
  project file) says, and names what another file sets. A shared save never takes a value from a personal file: when a
  guided form would copy one into the shared list or mapping, the save is refused and nothing is written. Save it under
  personal, or change the shared file in **Settings file**.
- **Paths.** Catalogue website exports and Solution folders resolve from `sourceRoot`. Canvas app folders and
  model-driven script folders resolve from the settings folder. Use **All settings > Exported files** to add
  these folders. Setting [model-driven client sources](../mirage/docs/model-driven-customizations.md) replaces
  automatic client discovery across your Solutions. Include all the client assets you need. Code apps require
  a standalone project file.
- **Data model.** The forms that add a website, and **Exported files**, ask for its
  [data model](configuration.md#which-data-model-does-your-site-use) and write `dataModel`. An export that records it
  shows the value instead, and so does a linked project file that declares it. Without a choice nothing is written, and the
  general defaults apply. Where `defaults`, an organization or the shared file below the personal one declares it,
  **Inherited** takes that value and **Not declared** writes `null`, which hides it. Next to it stand the authorization model and the Bootstrap version in force, each with its source,
  and a warning for a declaration that the export contradicts: it has no effect. The rows `dataModel` and
  `observed` under **More settings** show the defaults in force for this site.
- **Deployment profiles.** In **Exported files**, choose **Add them** for discovered profiles or **Add profile**
  to enter a name and choose files. A profile whose environment differs only in `observed.profiles` needs no file; the row
  `observed` opens the values per profile when one of them changes how the site answers. Choose a default or **No default
  profile**. Edit profiles that use a list of
  files in **Settings file**.
- **Live environments.** Enter an HTTP(S) origin without credentials, a path or a query string.
  Renaming an environment keeps its deployment profile. Rename an inherited environment in its source file.
- **Saves.** Guided edits preserve unrelated fields, comments, indentation and line endings. Replacing a whole
  document requires an explicit action. JSON project files stay JSON. Setup rejects saves with schema errors.
  Missing folders and placeholder origins are findings, not errors, so configuration can be completed step by step.
  When another process edited the file, reload before saving; unsaved form edits stay visible. If a save elsewhere in
  Setup changes a form you're editing, copy your edits, choose **Load saved values** and reapply them. This reloads
  only that form and keeps other drafts open.
- **Warnings.** A finding marked **warning** is shown and counted on its own, and the configuration stays ready. Setup warns
  about an environment that names an undeclared deployment profile, in the words of `lense doctor`. In the status API such a
  finding has `severity: warning`.
- **YAML anchors.** A setting that comes from a merge key (`<<: *portal`) or an alias becomes the site's own when you edit
  it; the anchored part stays as it is. Editing the anchored part changes every site that uses it, and the save notice
  names those settings. An edit that cannot keep the other settings is refused: change it in **Settings file**.
- **A valid configuration is not proof** of navigation, browser application or a deployed commit.

### API

| Route                                                        | Purpose                                                                                                                                                                 |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /_setup/api/status`                                     | Findings, stages, planned topology and `settingsCatalogue` (every editable key)                                                                                         |
| `GET /_setup/api/quick`                                      | Exports found in the folder                                                                                                                                             |
| `GET /_setup/api/folders?path=`                              | One folder of the folder picker (read-only)                                                                                                                             |
| `GET /_setup/api/port`                                       | A free local port                                                                                                                                                       |
| `GET /_setup/api/preview`                                    | Running previews of this configuration and the last operation                                                                                                           |
| `POST /_setup/api/preview`                                   | `{ action: start \| stop \| restart, site, pid }`; a `stop` during the start of the same site ends that start; `409` while another operation runs; setup token required |
| `GET /_setup/api/runtime/{dashboard,status,packs,preflight}` | Read-only relay to a Mirage preview on a loopback origin                                                                                                                |

## During a preview

Mirage serves the workspace at `/_setup/` on each runtime's administration address (the `setupUrl` it reports;
`/_setup/` on the portal address redirects there). Lense prints a separate loopback setup URL and links it from the
Paqvilo panel; the workspace is never mounted on a live portal origin. If development cannot start, run `paqvilo setup`
on its own to repair the project.

Saves apply on the next preview start: saving never redirects a running browser, resets simulator data, flushes
in-memory edits or changes source watchers. The workspace compares the runtime settings the preview loaded with those of
the saved configuration. When they differ, the restart command for the running product and site keeps the Mirage
startup profile, explicit Dataverse listener flags and `--portals` selection. If that profile has been removed, Setup
omits the command so a restart cannot silently switch to the site's default companion services. Setup and status
check the companion services selected by the profile and include changes on other portals of the same shared
organization. Changes to the saved source profile apply unless the launch explicitly selected a source profile.

Saves ensure project ignore rules for `.env`, personal configuration, a saved project file's local file and local
runtime state, preserving existing ignore-file content. While a save runs, `<file>.setup.lock` beside the settings
file, and beside the saved file when that is another one, keeps other setup sessions from overwriting it. A personal
file already tracked in Git must be untracked before private overrides can be saved.

Setup writes a temporary file beside the destination. For a new file, it uses a hard link where available to avoid
overwriting a file another program just created. For updates and on volumes without hard links, Setup rechecks the
destination and renames the complete temporary file. An external edit between that check and the rename can be lost.

On systems with Unix file modes, Setup tries to preserve the mode of an existing shared file and limits personal
files to owner access. On Windows, check the folder's access permissions before saving private settings.

Tooling requests have a two-minute deadline and timed-out writes are never retried automatically: the server may have
completed the write, so check the refreshed configuration before retrying.

## Security

The service accepts loopback connections only, confines file access to its selected configuration layers, validates
Host, Origin and a CSRF token for saves, and refuses symlinked configuration outputs. Treat it as a local development
tool with the same project access as the CLI.
