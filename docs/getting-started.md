# Getting started

Install Paqvilo in your project folder. You can start with an empty local Dataverse API, try the demo, or use
your own website and Solution exports. For a container-based installation, see [Docker](docker.md).

## 1. Install

| Tool                                                                        | Why                                                       |
| --------------------------------------------------------------------------- | --------------------------------------------------------- |
| [Node.js 26.13.1 or later in the 26.x line](https://nodejs.org/en/download) | Runs Paqvilo; includes npm and npx                        |
| Edge (default) or Chrome                                                    | The dedicated development browser                         |
| [Git](https://git-scm.com/downloads)                                        | Baselines for Lense markup patches and change comparisons |
| An editor such as [VS Code](https://code.visualstudio.com/download)         | Inspect opens sources in it (`code` by default)           |
| [.NET SDK 10 or later](https://dot.net)                                     | Runs plug-in assemblies on the modern .NET host           |

Windows runs plug-ins on .NET Framework by default. The [modern .NET host](../mirage/docs/dataverse-plugins.md#choosing-the-plug-in-host)
is optional on Windows and required on macOS and Linux. Linux also needs the ICU library. If the modern host cannot
find the SDK, a step of an [uploaded assembly](../mirage/docs/dataverse-plugins.md#uploaded-assemblies-run-by-default)
fails and names the cause.

In a new or existing project folder (run `npm init -y` only if there is no `package.json`):

```sh
npm init -y
npm install --save-dev paqvilo@1
npx --no-install paqvilo --help
npx --no-install paqvilo doctor --setup --browser msedge
```

`npx --no-install paqvilo` runs the installed copy; one install supplies both Lense and Mirage. `doctor --setup` checks
installed dependencies, Node and Git, and that the browser is installed: the one named by `--browser` (use `chrome` for
Chrome), else the one in `./paqvilo.config.yml`; with neither, or when that file cannot be read, it reports the browser
as not checked and why. Commit
`package.json` and `package-lock.json` (use `npm ci --ignore-scripts` for repeatable installs) and ignore
`node_modules/` and `.paqvilo/`. On Windows, run `git config core.longpaths true` in any repository that will hold deep
portal exports. On macOS, Inspect finds VS Code in `/Applications` or `~/Applications` when its `code` shell command is
not installed, and the panel shortcuts written **Alt+Shift+…** use the Option key.

### Start from the files you have

Run this in the folder where you want to keep your settings.

```sh
npx --no-install paqvilo setup --open
```

**Quick setup** suggests what to run. Review the checked items before choosing **Create project**.

| What you have                     | What to try first                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------- |
| No exports                        | Keep **Dataverse Web API** selected. Start the preview and copy the local API address under **Run it**. |
| A Solution with tables but no app | Start the API, open the simulator and inspect the imported tables.                                      |
| A Solution with staff apps        | Select **Model-driven apps** or **Canvas apps**. Follow the links under **Run it**.                     |
| One or more websites              | Choose the website exports. Review each project's Solution list before starting its preview.            |

New projects start in [dry-run mode](../mirage/docs/simulation-levels.md). Record edits last until restart.
To add your own tables, select a Solution under **Your exported files** and restart the preview.

Use **Change** beside **Your exported files** to select folders from another checkout. A website can run
without a Solution. If its forms or lists need extra metadata, add the unpacked Solution and restart.
For API access, register a local application in the simulator and follow the
[standalone organization guide](../mirage/docs/standalone-organization.md).

**Stop** ends the preview. **Ctrl+C** in the setup terminal ends the settings workspace. Reopen it with
the same command to edit the saved catalogue. If you also want a generated project with editor tasks
and test scripts, see [Scaffold your project](#2-scaffold-your-project).

### Try the demo

```sh
npx --no-install paqvilo mirage demo
```

This copies an editable sample into `paqvilo-example/`, loads invented data and opens the development browser on a free
port; no portal export or Power Pages account is needed. Keep the terminal running; close the browser or press
**Ctrl+C** to stop. Rerunning keeps your source edits and restores the sample dataset. Options: `--dir <folder>` (an
unrelated nonempty folder is never overwritten), `--browser chrome`, `--scaffold` (prepare the VS Code workspace without
starting). The [demo guide](demo.md) is the walkthrough.

## 2. Scaffold your project

For a new website project with scripts, test scaffolding and editor tasks, use a separate folder outside the demo.

```sh
npx --no-install paqvilo init ./my-portal-project
cd my-portal-project
npm run setup
npm run configure
```

`init` writes the project files. Add `--browser chrome` to the `init` command if you use Chrome.
`npm run setup` installs the dependencies and checks your tools. `npm run configure` opens the
[setup workspace](setup.md) and keeps the terminal busy until you press **Ctrl+C**. The
[project scaffold guide](project-scaffold.md) covers every generated script, multi-site projects and adopting an
existing project.

### Connect an export

Paqvilo reads a local export; it does not download or deploy the site. If you have none, use
[`pac pages download`](https://learn.microsoft.com/en-us/power-pages/configure/power-platform-cli-tutorial#download-website-content).
A layout that works without extra settings:

```text
my-portal-project/
  package.json
  paqvilo.config.yml
  sources/portal-export/   # the exported site (website.yml, web-pages/, ...)
  solutions/               # optional unpacked Dataverse Solutions
  .paqvilo/                # ignored local state
```

For that layout, set these values in the generated `paqvilo.config.yml` (in the setup workspace or by hand), keep its
other keys, and remove each `TODO(paqvilo-init)` marker as you settle it:

```yaml
sourceRoot: ./sources
sites:
  portal:
    source: portal-export
    environments:
      dev: https://your-portal.example.test
defaults:
  mirage:
    solutionRoots: [../solutions/Core] # [] when you have no Solution export
```

Declare the data model of the site with `mirage: { dataModel: standard }` or `enhanced`, because an export of
`pac pages download` does not record it: [how to find it](configuration.md#which-data-model-does-your-site-use).
When the site uses Bootstrap 5 or enhanced authorization and the export does not say so, add `mirage: { bootstrapVersion: 5 }`
or `authorizationModel: enhanced` to the site:
[declare the facts of each site](configuration.md#declare-the-facts-of-each-site-first).

Replace the URL with your online development environment. `source` and `solutionRoots` resolve from `sourceRoot`, so
`solutions/Core/` above is `../solutions/Core`. Save your changes, stop setup with **Ctrl+C** and check that the
export is readable.

```sh
npx --no-install paqvilo mirage inspect --config ./paqvilo.config.yml --site portal
```

Its `pages` should list your pages; review any `diagnostics`. Settings and export formats are in
[configuration](configuration.md); to check the files while you type, see
[your editor](configuration.md#check-the-files-in-your-editor).

### Check the generated project

Run `npm run check:scaffold` to locate unfinished choices. The default project also includes markers in
`pack/pack.mjs` for the pack description and website match, and in `test-browser/smoke.test.mjs` for local
fixtures and assertions. The generated `docs/acceptance.md` explains how to add a test. You can preview a
readable export while finishing these tasks. Once you resolve the markers, run:

```sh
git init
npm run editor:refresh
npm run check:project
```

Lense compares your sources with Git, so the folder that holds them must be in a Git repository; a first commit can
wait. Skip `git init` when the sources are in their own Git checkout. `editor:refresh` updates generated editor files and
`check:project` checks every site's configuration and paths offline.

## 3. Work locally with Mirage

```sh
npx --no-install paqvilo mirage dev --config ./paqvilo.config.yml --site portal
```

`mirage dev` reads the catalogue, opens the rendered portal in a dedicated browser and stops the runtime when that
browser closes. **Alt+Shift+P** opens the panel: **Inspect** follows an element to its templates, forms, tables and
access rules; **Tweaks** signs the browser in as a local persona and selects scenarios; the administration address
(`/_sim/`) manages simulated records and runtime settings.

A new state holds portal configuration and empty business tables, and every visitor starts anonymous. For generated
rows, stop the session and run:

```sh
npx --no-install paqvilo mirage data scaffold --config ./paqvilo.config.yml --site portal --profile smoke --state .paqvilo/smoke-state.json
npx --no-install paqvilo mirage dev --config ./paqvilo.config.yml --site portal --state .paqvilo/smoke-state.json
```

Scaffolding generates rows only for tables whose Solution metadata it finds; the report lists the others under
`referencedWithoutMetadata`. For realistic cases, add Solution metadata and register a
[data pack](../mirage/docs/data-packs.md). Background sessions and several portals are in the
[Mirage guide](../mirage/README.md).

## 4. Preview live with Lense

Lense compares local files with a Git baseline to patch literal markup. If the export is not yet committed, commit it
(run `git init` first if you skipped it above):

```sh
git config core.longpaths true
git add sources/portal-export
git commit -m "Baseline portal export"
```

The baseline records local files; it does not establish what is deployed online.

```sh
npx --no-install paqvilo lense dev --config ./paqvilo.config.yml --site portal --env dev
```

Sign in through the portal's own sign-in with your intended account, edit an exported CSS file and save; the stylesheet
is swapped in place, in same-origin frames and open web components too (other saved files reload the affected tabs).
**Online / Local** in the panel compares responses.
Liquid and Dataverse still run online, so portal actions change live data and server-side changes still need deployment.
See [Lense](lense.md).

## Troubleshooting

| Problem                                      | Action                                                                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `node` or `npm` is not recognized            | Install Node.js, then reopen the terminal and editor.                                                                   |
| PowerShell blocks `npm.ps1`                  | Use Command Prompt (VS Code terminal dropdown) for the same commands.                                                   |
| The `paqvilo` command is missing             | Run from the folder containing `package.json`, after `npm install --save-dev paqvilo@1`.                                |
| A demo folder is rejected                    | Choose a new folder with `--dir ./another-demo`.                                                                        |
| Edge cannot launch                           | Install Edge, or add `--browser chrome`.                                                                                |
| Mirage does not start                        | Read the failure's phase, then `.paqvilo/mirage/logs/startup-*.log`; `mirage preflight` names blocking requirements.    |
| A command fails in a script                  | Check the [CLI exit status](cli.md#output-and-exit-status). For commands supporting `--json`, inspect `error.code`.     |
| Exported pages are missing                   | Point `sourceRoot`/`source` at the folder holding the export and rerun `mirage inspect`.                                |
| Mirage lists are empty or access is denied   | Add rows, sign the browser in as a local persona and check its table permissions.                                       |
| A saved change is missing in Lense           | Check applied resources, unmatched patches, `needsDeploy` and failed requests in the panel.                             |
| Inspect cannot open the editor               | Set top-level `editor` in `paqvilo.config.yml`, or `PAQVILO_EDITOR`, to the editor command or executable, then restart. |
| A deep export fails to add to Git on Windows | Run `git config core.longpaths true` in that repository.                                                                |
