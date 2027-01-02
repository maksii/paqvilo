# Configuration

A shared `paqvilo.config.yml` (the catalogue) connects source exports, live environments and local runtimes. Create one
with [project scaffolding](project-scaffold.md), or edit it in the [setup workspace](setup.md) with
`paqvilo setup --open`. Unknown catalogue keys are rejected, and the refusal ends with the keys that are accepted
there (`Unknown setting sites.portal.bogus; expected source, sourceProfile, ...`). For a platform setting, a long list,
it names the closest ones and where all are listed. A file that is
not valid YAML is refused by position, without its content, for example
`paqvilo.config.yml is not valid YAML (BAD_INDENT at line 3, column 1). Fix the file.` Catalogue and
project files accept YAML anchors and merge keys (`<<: *base`).

## Select a catalogue

Catalogue commands use `--config <file>` or look for `paqvilo.config.yml` in the working directory.
If the file is missing, run `paqvilo setup --open` to create it or pass the path to an existing catalogue.

- In an interactive terminal, `lense dev`, `mirage dev` and `mirage start` open [setup](setup.md) when the
  catalogue is missing and you haven't supplied `--project` or `--json`. Save, press **Ctrl+C** and rerun the command.
  `mirage start --json` reports `CONFIG_NOT_FOUND`. The interactive `dev` commands reject `--json` for startup.
- Without a catalogue or an explicit `--config`, you can pass `--source <export>` or Mirage `--project <file>`
  without `--site`. The toolkit uses its bundled example's site defaults and keeps `.env`, personal settings and
  `.paqvilo/` state in the working directory. Setup always edits your own project.
- `mirage status` and `mirage stop` can still find runtimes recorded for a removed catalogue.

For example, this catalogue defines a portal, two live environments and a local Mirage preview.

```yaml
sourceRoot: ./sources
defaultSite: portal
portals: selected
sites:
  portal:
    source: portal-export
    defaultEnv: dev
    environments:
      dev: https://your-portal.example.test
      production:
        url: https://production.example.test
        caution: true
    mirage:
      port: 8787
      solutionRoots: [../solutions/Core]
      dataPacks:
        - id: sample-data
          module: ./pack/pack.mjs
      preset: sample-data-empty
      presetMode: bootstrap
```

The pack and preset are project-owned examples (`paqvilo init --pack sample-data` generates this pack with its empty
preset); register only modules you trust. A preset is found only when its pack's `matches()` accepts the export.

| Path                                                       | Resolved from                                      |
| ---------------------------------------------------------- | -------------------------------------------------- |
| `sourceRoot`                                               | Catalogue directory                                |
| Site `source` and `mirage.solutionRoots`                   | Resolved source root                               |
| Pack modules, `mirage.project`, local head assets          | Catalogue directory                                |
| `--repo`                                                   | Invoking working directory; overrides `sourceRoot` |
| `PAQVILO_REPO` or `PAQVILO_SOURCE_ROOT`                    | Catalogue directory, overriding `sourceRoot`       |
| `PAQVILO_<SITE>_SOURCE`                                    | Catalogue directory                                |
| Paths inside a standalone Mirage project or its local file | That project file's directory                      |

`--source` selects an export folder directly. Live Lense Inspect reads the selected Solution roots without starting
Mirage or loading pack code; missing managed metadata is reported.

A site with no `source`, no `environments` and a `mirage.runtime.kind` of `model-driven` or `dataverse-api` is a
Mirage-only site. `init --check` asks it for neither an environment nor an export; `lense list` lists it; `lense doctor`
runs only its Mirage checks; `mirage dev|start|stop --site <id>` run it, and `--portals all` starts and stops it beside
the portals without adding it to the Lense selector. `mirage init` writes no project file for it. Lense commands that
need a portal target refuse it (`mirage_only_site`).

## Personal settings and worktrees

Settings resolve in this order, highest first:

1. CLI options.
2. Shell `PAQVILO_*` variables.
3. `.env` beside the selected catalogue.
4. `paqvilo.config.local.yml` beside that catalogue (same format as the catalogue). Mappings merge, and a list, a value or
   `null` replaces the shared one; only the files of [`corrections`](../mirage/docs/corrections.md#where-to-name-the-files)
   add up.
5. The shared catalogue.

A version 2 Mirage project file has its own [personal file](#personal-project-settings).

Keep `paqvilo.config.local.yml`, `*.local.yml` project files, `.env` and `.paqvilo/` ignored. `paqvilo lense use [site] [env]` writes the selection
to `.env`; `paqvilo lense list --settings` shows every setting and its origin; `paqvilo lense list --json` exposes
resolved paths under `resolved` (programmatic: [`resolveCatalogue`](public-api.md#resolve-editor-paths)).

Save `.env` and a JSON project file as UTF-8. A byte order mark is ignored. A file with UTF-16 text is refused by name:
`>` and `>>` write it in Windows PowerShell 5.1.

A Windows path in `.env` can stand without quotes, in single quotes or in double quotes. In double quotes `\n` is part of
the path, not a line break: `PAQVILO_REPO="D:\new site"` works.

| Variable                                                | Meaning                                                                                                            |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `PAQVILO_REPO`                                          | Portal checkout/worktree root for shared relative site sources (`--repo`)                                          |
| `PAQVILO_SOURCE_ROOT`                                   | Alias for `PAQVILO_REPO`. Shell values win over `.env`. If both names occur together, `PAQVILO_REPO` wins.         |
| `PAQVILO_SITE`, `PAQVILO_ENV`                           | Site and its environment                                                                                           |
| `PAQVILO_URL`, `PAQVILO_SOURCE`                         | Site URL or export folder instead of the configured one; ignored when `--site` (or for the URL, `--env`) is passed |
| `PAQVILO_PORTALS`                                       | `selected` or `all`                                                                                                |
| `PAQVILO_SCOPE`, `PAQVILO_BASELINE`                     | `all`/`changed`; Git ref that stands for what is deployed                                                          |
| `PAQVILO_START_PATH`                                    | First tab only                                                                                                     |
| `PAQVILO_BROWSER`, `PAQVILO_HEADLESS`                   | `msedge`, `chrome` or `chromium`; no browser window                                                                |
| `PAQVILO_PROFILE_DIR`, `PAQVILO_PROFILE`                | Folder of toolkit profiles; named profile (1–64 letters, digits, `_`, `-`; case-insensitive)                       |
| `PAQVILO_USER_DATA_DIR`, `PAQVILO_PROFILE_DIRECTORY`    | Existing browser user-data root (relative to the catalogue) and its child profile, e.g. `Default`                  |
| `PAQVILO_CDP_URL`, `PAQVILO_DEBUG_PORT`                 | Attach to a running browser (endpoint, or a channel such as `msedge`); launched browser debugger port (`0` = off)  |
| `PAQVILO_BYPASS_CSP`                                    | `true` bypasses Content-Security-Policy in the dev browser (default `false`)                                       |
| `PAQVILO_AGENT`, `PAQVILO_LIVE_RELOAD`, `PAQVILO_PANEL` | `false` disables the agent API, reload on save, or the page panel                                                  |
| `PAQVILO_EDITOR`                                        | Command run as `<command> -g file:line` from the panel (default `code`)                                            |
| `PAQVILO_SOURCE_MAPS`                                   | `false` serves Lense overlays without debugger metadata                                                            |
| `PAQVILO_WORKTREE_SOURCES`                              | `main-checkout` uses the sources of the main checkout that a linked worktree lacks (default `own`)                 |
| `PAQVILO_<SITE>_SOURCE`, `PAQVILO_<SITE>_ENV_<NAME>`    | Override a site's export folder, or add an environment URL; an undeclared `<SITE>` adds a site                     |

`<SITE>` is the site name in upper case with `-` written as `_`; `<NAME>` becomes a lower-case environment name with `_`
as `-`. An undeclared `<SITE>` adds a site named in lower case (`PAQVILO_MY_SITE_SOURCE` adds `my_site`). Any other
`PAQVILO_*` variable in `.env` or the shell is an error, except the tool variables read directly by scripts (such as
`PAQVILO_DEBUG` and `PAQVILO_KEEP_TEMP`, or `PAQVILO_MIRAGE_NAME`, the instance name a Mirage runtime reports in its
[identity](../mirage/docs/runtime-identity.md)) and the variables that Paqvilo sets for the processes it starts. A
`preStart` command or a companion service can therefore run `paqvilo` or call `loadConfig` with its own environment.
Boolean values accept `true/false`, `1/0`, `yes/no` and `on/off`.

Linked worktrees do not inherit another checkout's `.env`. Keep the catalogue, its local file and `.env` in a shared
external folder, select it with `--config`, and point `PAQVILO_REPO` (or `--repo`) at the current worktree. Refresh
generated editor paths with `paqvilo init --refresh-editor` after changing checkouts. Sign-in state is never copied
between worktrees.

A catalogue inside the repository names its sources relative to itself, so in a linked worktree a source that lies beside
the main checkout, or ignored inside it, is missing. The error then names the path in the main checkout. To use it, set
`worktreeSources: main-checkout` in the catalogue, in the personal file or in a Mirage project file, or
`PAQVILO_WORKTREE_SOURCES=main-checkout`:

```yaml
# paqvilo.config.local.yml
worktreeSources: main-checkout
```

Only paths that do not exist in the worktree are taken from the main checkout, and `doctor`, `inspect` and `preflight`
list each of them as `MAIN_CHECKOUT_SOURCE`. Without the setting nothing is read there. It does not apply with `--repo`
or `PAQVILO_REPO`, which already name a checkout. In `pluginAssemblySources`, folders and exclusions written as
`{ sourceRoot: <path> }` follow the same fallback. Plain paths stay relative to the configuration file.

### Expected branch of the sources

The sources of a site often lie in several repositories, and it is easy to combine the export of one branch with the
values of another environment. State which branch belongs to an environment, or to a
[deployment profile](../mirage/docs/deployment-profiles.md#expected-branch):

```yaml
sites:
  sample:
    source: ../portal/site
    environments:
      dev: { url: https://sample-dev.example.com, expectedBranch: main }
      test:
        url: https://sample-test.example.com
        expectedBranch: { portal: release/*, solutions: [main, release/*] }
    mirage:
      solutionRoots: [../solutions/Core]
```

`expectedBranch` is a branch, a pattern in which `*` stands for any text, or a list of them. A mapping gives each checkout
its own by the name of its folder. `'*'` stands for all others. To check a repository used only for deployment files,
name it explicitly, for example `expectedBranch: { '*': main, settings: stable }`. The check includes that repository
when a profile in use reads files from it. `lense doctor`, `mirage inspect` and `mirage preflight`
warn with `SOURCE_BRANCH_MISMATCH` about each checkout that is on another branch, naming the checkout, its branch and the
expected one. `lense doctor --strict` and `--fail-on warning` fail on it. A checkout without a branch (detached HEAD, as in
CI) matches when a branch or tag of that name points at its commit. Git is only read: nothing is fetched, switched or
pulled. To _select_ a checkout by its branch instead, use
[`sourceProfiles`](#choose-an-existing-checkout-for-each-environment).

`environments.<name>.deploymentProfile` must name a file of the export (`deployment-profiles/<name>.deployment.yml`) or one
of the site's `deploymentProfiles`, in any letter case. Lense and the hosted comparison use either; where both have the
name, Lense takes the file of the export as the live baseline. `lense doctor` warns with `ENVIRONMENT_PROFILE_UNDECLARED` about every environment that
names another one, with the names there are; `--env` limits it to one environment, and `--strict` fails on it.
`init --check` reports it too, and Setup shows it as a warning.

Browser profiles keep identities separate. `browser.profile` cannot be combined with `browser.userDataDir`;
`browser.profileDirectory` requires `browser.userDataDir` (the profile to launch) or `browser.cdpUrl` (the open profile
of the attached browser to use); `browser.cdpUrl` cannot be combined with `browser.profile` or `browser.userDataDir`.
[Which browser profile](lense.md#which-browser-profile) has the steps for each choice. An attached CDP browser stays
user-owned: clear an inherited `browser.debugPort` with `null`, `PAQVILO_DEBUG_PORT=0` or
`dev --debug-port 0`, and attach your debugger to that browser's own endpoint.

## Check the files in your editor

The package contains a JSON Schema for each configuration file, so an editor completes the settings, shows what they are
for and marks an unknown key or a wrong value while you type. It reads the schema from the installed package and needs no
connection. In Visual Studio Code install the YAML extension (`redhat.vscode-yaml`) and put this comment on the first
line of the file:

```yaml
# yaml-language-server: $schema=./node_modules/paqvilo/schemas/catalogue.schema.json
```

| File                                                | Schema                                                 |
| --------------------------------------------------- | ------------------------------------------------------ |
| `paqvilo.config.yml` and `paqvilo.config.local.yml` | `node_modules/paqvilo/schemas/catalogue.schema.json`   |
| A Mirage project file and its `<name>.local.yml`    | `node_modules/paqvilo/schemas/project.schema.json`     |
| A [corrections file](../mirage/docs/corrections.md) | `node_modules/paqvilo/schemas/corrections.schema.json` |

The path is relative to the file that has the comment. `paqvilo init`, `mirage init` and
`mirage compare-hosted --draft` write the comment into new files.
A JSON project file cannot hold a comment, and the loader refuses a `$schema` key in it: name the schema in the
`json.schemas` setting of the editor instead.

The schema knows names, types, choices, ranges and the form of IDs, operation keys and file names. It does not know your
files or how settings depend on each other, so run `npx --no-install paqvilo init --check` as well.

## Choose an existing checkout for each environment

If the normal folders work for you, skip this section. A **source profile** lets a catalogue site read different
working copies on the next launch. Configure it in `paqvilo.config.yml` or open **All settings → Settings file**
in Setup. This example uses three repositories beside the catalogue. The portal repository already has worktrees
on `master`, `dev` and `stage`. The other two repositories contain Solution exports and trusted plug-in builds.

```yaml
sourceRoot: ../portal
sites:
  web:
    source: export
    defaultEnv: dev
    environments:
      prod: { url: https://prod.example.test, caution: true, sourceProfile: production }
      dev: { url: https://dev.example.test, sourceProfile: development }
      test: { url: https://test.example.test, sourceProfile: staging }
    mirage:
      solutionRoots: [core, extensions]
      solutionOrder: explicit
      pluginAssemblyBuilds: ../plugins/bin
    sourceProfiles:
      production: { portal: { branch: master } }
      development: { portal: { branch: dev } }
      staging: { portal: { branch: stage } }
      combined:
        portal: { branch: master }
        solutions: { repo: ../solutions, branch: stage }
        plugins: { repo: ../plugins, branch: release }
```

Only listed components move. Here the first three profiles read `core` and `extensions` under the usual
`sourceRoot`. The `combined` profile reads both folders under the Solution worktree, still in the listed order.
For a portal alone, omit the entire `mirage` block and the `combined` profile. For a Solution-only site use a
site-level `sourceProfile` with no portal or environments, as shown here under `sites`.

```yaml
api:
  sourceProfile: staging
  sourceProfiles:
    staging: { solutions: { repo: ../solutions, branch: stage } }
  mirage:
    runtime: { kind: dataverse-api }
    solutionRoots: [core, extensions]
    solutionOrder: explicit
```

### Switch and check

- In **All settings → Exported files → Source profiles**, review the resolved paths, branch, commit and local
  changes. **Save personal choice** writes an override to `paqvilo.config.local.yml`. **Use inherited setting**
  removes that override. The picker appears only for sites with profiles. You can also put machine-specific
  `repo` or `worktree` values under the same profile and component keys in this personal file.
- For a single launch, use `--pick` in an interactive terminal or pass `--source-profile NAME`. This overrides the
  environment choice, then the site's `sourceProfile`. Use `default` to return to the configured folders. A custom
  URL uses the site default. With Lense `--portals all`, the flag selects the initial target's profile. Other
  environments keep their own settings. REAL DATA confirmations and origin restrictions still apply.
- Restart to change a running selection. Existing sessions keep their paths and see ordinary edits there. Use the
  stop command printed at startup. A recorded Mirage session can still be stopped after a worktree disappears.
  Named selections have separate generated Lense maps and default Mirage state. An explicit `--state` is your
  choice of file.
- When several previews share a site, Setup's **Start & check** shows the selected environment and profile.
  Stop and Restart check the displayed process again. If the choice has changed, refresh before trying again.
  Select the other profile to manage its preview, or use its original stop command. In the CLI, include
  `--source-profile default` to select only the ordinary folders. Omitting the flag can match several profiles.

```sh
paqvilo lense list --site web --env dev --json
paqvilo lense doctor --site web --env test --source-profile combined --mirage
paqvilo mirage inspect --site web --env test --source-profile combined --json
paqvilo mirage start --site web --env test --source-profile combined
paqvilo mirage status --site web --env test --source-profile combined
paqvilo mirage stop --site web --env test --source-profile combined
paqvilo mirage dev --site api --source-profile staging
```

### Paths, trust and precedence

- `branch` is an exact short local branch name. Its checkout must already exist. A component's `repo` points at a
  checkout root and takes priority over `--repo`, then `PAQVILO_REPO` or `PAQVILO_SOURCE_ROOT`, then `sourceRoot`.
  `repo` alone selects its current branch. Pin `worktree` to a particular checkout of the
  same repository to disambiguate matches. Both paths are relative to the catalogue directory or absolute.
  A supplied branch must match. Detached, missing or ambiguous selections fail. Paqvilo reads Git locally and
  never fetches, switches branches, creates worktrees or cleans files. Local edits are included. A branch or
  `--baseline` comparison does not identify a deployed version.
- `portal` resolves the site's `source` in its selected tree. A direct `--source` or effective personal source
  override wins for that component. `solutions` moves the full non-empty `mirage.solutionRoots` list together.
  A sibling path like `../SolutionA/export` resolves from the configured source root and must fall inside the
  repository selected by `solutions.repo`. For exports from several independent repositories, omit
  `solutions` and use explicit paths for each root, or repeat `--solution-root` on Mirage commands that support it
  to replace the list. The Solution dependency or explicit layering policy stays in effect.
- `plugins` selects prebuilt DLLs at the same relative path as the trusted catalogue-relative
  `mirage.pluginAssemblyBuilds` directory in its repository. Only select builds you trust to execute locally.
  Missing or incompatible registered assemblies fail the selection. Check the paths, versions and SHA-256
  hashes in Mirage's JSON output. The ordinary fallback still applies without a plug-in selection.
  Paqvilo does not build code or replace live plug-ins. `observed.pluginSources` remains debugger mapping only.
  Pack modules and other trusted configuration paths stay anchored. See [plug-ins](../mirage/docs/dataverse-plugins.md).
- A [standalone project](#standalone-mirage-projects) owns its portal, Solution and build paths. Switch with
  `paqvilo mirage start --project ./release.yml --portal web` or another project file. Explicit `--project`
  bypasses catalogue defaults unless the project opts into inheritance below. It rejects an explicit named source
  profile. For a site linked via `mirage.project`,
  choose `--source-profile default` to use the linked file. To use named profiles instead, define a catalogue
  site with its own paths as above and no project link. Project files are never rewritten by profile selection.

## Lense catalogue settings

Top level:

| Key               | Default             | Meaning                                                                                                                               |
| ----------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `sourceRoot`      | catalogue directory | Root for relative site sources                                                                                                        |
| `defaultSite`     | first site          | Site used when none is selected                                                                                                       |
| `portals`         | `selected`          | `all` makes every configured target available in one browser                                                                          |
| `includeCaution`  | `false`             | Let `portals: all` include `caution` environments                                                                                     |
| `worktreeSources` | `own`               | `main-checkout` uses the sources of the main checkout that a [linked worktree](#personal-settings-and-worktrees) lacks                |
| `organizations`   |                     | Groups of sites with a [shared Mirage store](../mirage/docs/toolkit-integration.md#shared-organizations)                              |
| `tenants`         |                     | Sites with [an organization each and one authority](../mirage/docs/toolkit-integration.md#several-organizations-behind-one-authority) |
| `sites`           |                     | Sites by identifier                                                                                                                   |
| `defaults`        |                     | Site keys applied to every site, except `source`, `sourceProfiles`, `sourceProfile`, `defaultEnv`, `environments`                     |
| `browser`         | see below           | Dev browser                                                                                                                           |
| `agent.enabled`   | `true`              | Authenticated local [agent API](lense.md#agent-api-reference)                                                                         |
| `liveReload`      | `true`              | Reload tabs on save                                                                                                                   |
| `panel`           | `true`              | Show the dev panel                                                                                                                    |
| `editor`          | `code`              | Command that opens a file from the panel                                                                                              |
| `sourceMaps`      | `true`              | Debugger metadata on Lense overlays (Mirage has its own `mirage.sourceMaps`)                                                          |

`browser`: `channel` (`msedge`), `headless` (`false`), `profileDir` (`.paqvilo/profiles`), `profile`, `userDataDir`,
`profileDirectory`, `cdpUrl` (an `http`, `https`, `ws` or `wss` endpoint, or a channel such as `msedge`), `debugPort`
(0 or `null` = off) and `bypassCSP` (`false`). The last six default to `null`/`false`.

Site keys (also accepted under `defaults` where noted above):

| Key                                    | Default           | Meaning                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`                               |                   | Export folder, relative to the source root                                                                                                                                                                                                                                                                                                                                                          |
| `sourceProfiles`, `sourceProfile`      |                   | [Named checkouts and site default](#choose-an-existing-checkout-for-each-environment)                                                                                                                                                                                                                                                                                                               |
| `defaultEnv`                           | first environment | Environment used when none is selected                                                                                                                                                                                                                                                                                                                                                              |
| `environments.<name>`                  |                   | A URL, or `{ url, baseline?, scope?, startPath?, caution?, sourceProfile?, deploymentProfile?, expectedBranch? }`; `caution: true` asks for confirmation before switching to it in the panel; `deploymentProfile` names the export's Pages profile (`deployment-profiles/<name>.deployment.yml`) the environment is uploaded with, which Lense compares live pages with instead of a Mirage profile |
| `startPath`                            | `/`               | First tab only                                                                                                                                                                                                                                                                                                                                                                                      |
| `scope`                                | `all`             | `changed` overlays only files that differ from the baseline                                                                                                                                                                                                                                                                                                                                         |
| `webFiles.enabled`, `webFiles.exclude` | `true`, `[]`      | Web-file overlays; URL globs to leave online                                                                                                                                                                                                                                                                                                                                                        |
| `inline.enabled`, `inline.kinds`       | `true`, all       | Inline block overlays of kinds `page-js`, `page-css`, `basic-form-js`, `advanced-form-step-js`, `list-js`                                                                                                                                                                                                                                                                                           |
| `inline.minSimilarity`                 | `0.5`             | 0..1 match threshold for an inline block in served HTML                                                                                                                                                                                                                                                                                                                                             |
| `inline.injectMissingPageBlocks`       | `true`            | Inject a page block the served HTML does not contain                                                                                                                                                                                                                                                                                                                                                |
| `markup.enabled`, `markup.kinds`       | `true`, all       | Literal HTML baseline patches of kinds `web-template`, `content-snippet`, `page-copy`, `page-summary`, `metadata-markup`                                                                                                                                                                                                                                                                            |
| `markup.baseline`                      | `HEAD`            | Git ref the markup patches compare against (`--baseline`, `PAQVILO_BASELINE` and an environment `baseline` override it)                                                                                                                                                                                                                                                                             |
| `routes`                               | `[]`              | `{ url, file \| dir \| passthrough: true }`: URL glob (`*` one segment, `**` any depth) to a local file, a folder, or the online site                                                                                                                                                                                                                                                               |
| `analysis.limits`                      | built-in ceilings | Static analysis budget of this site: `{ files, directories, entries, fileBytes, archiveBytes, totalBytes, roots }`, each raised or lowered up to its maximum; `--analysis-limit` overrides; [bounded local inventory](static-analysis.md#bounded-local-inventory)                                                                                                                                   |
| `analysis.failOnRules`                 | `[]`              | Analysis rules whose findings fail `analyze` and `lense doctor` whatever `--fail-on` is, such as `[DV-ENV-001]`; `--fail-on-rule` overrides; [findings and gates](static-analysis.md#findings-and-gates)                                                                                                                                                                                            |
| `mirage`                               |                   | [Local runtime options](#local-runtime-options)                                                                                                                                                                                                                                                                                                                                                     |

A route that matches but finds no local file falls through to the automatic mapping. Markup patches do not execute
Liquid; inspect applied resources and unmatched patches after refreshing.

## Local runtime options

`defaults.mirage` holds shared Mirage defaults and `sites.<id>.mirage` overrides them. Restart running previews after
changing them.

A model-driven app or an API without Power Pages runs from a version 2 Mirage project with
`runtime: { kind: model-driven }` or `{ kind: dataverse-api }`, `solutions` and optional `dataPacks`; it needs no
`portals` or reference origin. `runtime.defaultApp` applies only to a model-driven surface and
takes an application GUID or AppModule unique name. `simulation.level` is
`dry-run`, `simulation` or `deep`. `modelDriven: { trustedExtensions: true }` runs
[form scripts, commands and PCF controls](../mirage/docs/model-driven-customizations.md). See the
[standalone example](../mirage/docs/standalone-organization.md) and the
[pack data ownership contract](../mirage/docs/simulation-levels.md).

### Settings table

Every Mirage setting is one row of `MIRAGE_SETTINGS` in `mirage/lib/config-keys.mjs`; the catalogue and project key
lists and every runtime option assembly derive from it. Scopes: `catalogue` (`sites.<id>.mirage`, `defaults.mirage`),
`project` (top level of a Mirage project file) and `portal` (a project portal entry). When several scopes set a key,
portal wins over project, which wins over the catalogue site; `dataPacks` is read from the catalogue alone (project
packs arrive through the project summary), and `platform`, `deploymentProfiles`, `confinePortalPages`, `externalAssets`
and `externalFrameOrigins` put the catalogue site first. A project wins only for keys it sets.
`environmentVariables` adds up: a value of the project replaces only the same variable of the catalogue, in any letter case. A key whose contract
module has not registered its validator is accepted as an object and reported as `CONFIG_KEY_PARSER_PENDING`. A
version 1 project file still loads with an unknown key, which `mirage inspect` and the runtime's startup diagnostics
report as a `PROJECT_CONFIG_KEY_UNKNOWN` warning; a version 2 file is refused.

A value that applies anyway, because it is the default or is inherited from `defaults`, an organization, `extends`, a
parent profile or the shared file, is needless. `mirage inspect`, `mirage preflight` and the diagnostics of a start list
such values in one information finding for each file, `SETTING_WITHOUT_EFFECT`, with their lines. You can delete all of
them together. A value that only equals what Mirage derives from the machine, the state or the export is not listed, such
as `port`, `nodeHeapMb`, a [fact of the site](#declare-the-facts-of-each-site-first) or a value of `platform`. An empty list or map is not listed either, nor is a
setting that both the catalogue and the project file state, because one of them wins over the other. `mirage inspect` also lists `pluginRules` switches that the
[modes of the plug-in steps](../mirage/docs/operations.md#operation-groups) make needless. `observed` has [its own finding](#observed-platform-behaviour).

<!-- settings-table: node scripts/settings-docs.mjs writes names and scopes from MIRAGE_SETTINGS (mirage/lib/config-keys.mjs) and keeps Purpose -->

| Setting                   | Scopes                     | Purpose                                                                                                                                                                                                                                                                       |
| ------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project`                 | catalogue                  | Project file of this site, relative to the catalogue folder.                                                                                                                                                                                                                  |
| `solutionRoots`           | catalogue                  | Unpacked Solution folders and Solution ZIPs, relative to the portal checkout root; `{ sourceRoot: <path> }` means the same.                                                                                                                                                   |
| `solutionOrder`           | catalogue, project         | `derived` (Solution dependency order, independent Solutions as listed; default) or `explicit` (listed order).                                                                                                                                                                 |
| `dataPacks`               | catalogue, project         | Trusted pack modules (`{ id, module }` or a path); [data packs](../mirage/docs/data-packs.md).                                                                                                                                                                                |
| `connectorScripts`        | catalogue, project         | Trusted custom connector C# scripts (`{ connector, sha256 }`); any other `script.csx` is refused.                                                                                                                                                                             |
| `port`                    | catalogue, project         | Local port (default 8787; 0 chooses a free port). A project with several portals uses consecutive ports from this one.                                                                                                                                                        |
| `stateFile`               | project                    | State file in a [folder of its own](#port-state-file-and-browser) under `.paqvilo/`, relative to the project file; it wins over `stateDirectory`. With several portals `DIR/FILE` becomes `DIR/<portal>/FILE`.                                                                |
| `browser`                 | project                    | [Browser settings](#port-state-file-and-browser) of `mirage dev` for this project, over the catalogue's `browser`. Folders are relative to the project file.                                                                                                                  |
| `startupTimeout`          | catalogue, project         | Longest start-up silence of `mirage start` and `dev` in milliseconds (1,000–600,000, default 120,000); [start commands and limits](#start-commands-and-limits).                                                                                                               |
| `preStart`                | catalogue, project         | Trusted commands that `mirage start` and `dev` run first; [start commands and limits](#start-commands-and-limits).                                                                                                                                                            |
| `nodeHeapMb`              | catalogue, project         | Heap limit of the runtime's Node process in MB (256–1,048,576); [start commands and limits](#start-commands-and-limits).                                                                                                                                                      |
| `dotnetBuilds`            | catalogue, project         | .NET projects that companion services run, by name; `mirage start` and `dev` build what is out of date. A service names them in `builds`; [builds of companion services](../mirage/docs/companion-builds.md).                                                                 |
| `companionServices`       | catalogue, project         | [Trusted local companions](../mirage/docs/data-packs.md#companion-services) for a site or a [standalone version 2 project](../mirage/docs/standalone-organization.md#companion-services). Includes `serviceClient` for .NET connection strings.                               |
| `profiles`                | catalogue                  | [Startup profiles](../mirage/docs/data-packs.md#startup-profiles) for teams sharing a portal state.                                                                                                                                                                           |
| `operations`              | catalogue, project         | [Default local modes and flow activation](../mirage/docs/operations.md#default-modes) by operation key.                                                                                                                                                                       |
| `operationGroups`         | catalogue, project         | [Named sets](../mirage/docs/operations.md#operation-groups) of `operations` and `pluginRules` for startup profiles and companion services.                                                                                                                                    |
| `preset`                  | catalogue, project         | Startup data preset ID.                                                                                                                                                                                                                                                       |
| `presetMode`              | catalogue, project         | `always` (default) or `bootstrap`. `always` reapplies the preset at startup, resetting local edits; `bootstrap` applies it only when no state file exists; pack rules still [follow the pack](../mirage/docs/data-packs.md#changed-packs-and-kept-state).                     |
| `presetConfiguration`     | catalogue, project         | `data-only` (default) or `apply` (also apply the preset's linked configuration when it is seeded).                                                                                                                                                                            |
| `confinePortalPages`      | catalogue, project, portal | Confine portal pages with a content security policy. `browserAccess: true` of a companion service [admits its address](../mirage/docs/content-security-policy.md#pages-that-call-a-companion-service).                                                                        |
| `externalAssets`          | catalogue, project, portal | Allow external assets in confined pages.                                                                                                                                                                                                                                      |
| `externalFrameOrigins`    | catalogue, project, portal | Origins confined pages may frame.                                                                                                                                                                                                                                             |
| `localResources`          | catalogue, project         | Local files that pages load instead of [external scripts, style sheets and frames](../mirage/docs/platform-resources.md#replace-external-resources).                                                                                                                          |
| `observed`                | catalogue, portal, project | [Observed platform behaviour](#observed-platform-behaviour) of the site.                                                                                                                                                                                                      |
| `dataModel`               | catalogue, portal          | Power Pages data model of the export (`standard` or `enhanced`), only when the export does not record it. Unrelated to deployment profiles of the same names.                                                                                                                 |
| `authorizationModel`      | catalogue, portal          | How the site checks table permissions (standard, or enhanced for enhanced authorization), only when the export does not record it.                                                                                                                                            |
| `bootstrapVersion`        | catalogue, portal          | The Bootstrap version of the site (3 or 5), only when the export has no site setting Site/BootstrapV5Enabled.                                                                                                                                                                 |
| `compat`                  | catalogue                  | Local compatibility adapters; [below](#local-assets-and-compatibility).                                                                                                                                                                                                       |
| `head`                    | catalogue                  | Local head stylesheets and scripts; [below](#local-assets-and-compatibility).                                                                                                                                                                                                 |
| `render`                  | catalogue                  | `timeLimitMs`: Liquid render budget, 1–3,600,000, default 60,000; [render limits](public-api.md#render-local-pages-within-a-budget).                                                                                                                                          |
| `trace`                   | catalogue, project         | Request tracing: level (`off`, `summary`, `full`), retained traces, spans per trace, payload bytes, persist; all change at run time in `/_sim/`; [request tracing](../mirage/docs/tracing.md).                                                                                |
| `time`                    | catalogue, project         | [Server time and dates of records](../mirage/docs/time.md): server (the time to start with), zone, tokens, pages, asOf, exclude, situations and the situation to start with.                                                                                                  |
| `logs`                    | catalogue, project         | `retain`: log lines kept for the `/_sim/` log stream and `GET /_sim/api/logs` (0–50,000, default 2,000; 0 keeps none).                                                                                                                                                        |
| `sourceMaps`              | catalogue, project, portal | File-backed debugger metadata on served scripts and styles (default `true`); `false` serves original bytes. Independent of the top-level Lense `sourceMaps`.                                                                                                                  |
| `personaContexts`         | catalogue                  | Persona context runtimes; [isolated contexts](../mirage/docs/persona-catalog.md#isolated-contexts-and-scenarios).                                                                                                                                                             |
| `identityProvider`        | catalogue                  | Local sign-in chooser text, layout and assets; `newUser: auto \| always \| never` (default `auto` follows the site's registration settings); [pickers](../mirage/docs/persona-catalog.md#identity-provider-and-lense-pickers).                                                |
| `deploymentProfiles`      | catalogue, project, portal | Deployment profile files, by profile: a profile can take those of another with `extends`, and `differs` lists the keys or patterns whose values are meant to differ (a site's list extends that of `defaults`); [deployment profiles](../mirage/docs/deployment-profiles.md). |
| `corrections`             | catalogue, project, portal | Files with local corrections of the exported portal, applied in memory after the deployment profile; [corrections](../mirage/docs/corrections.md).                                                                                                                            |
| `acceptedFindings`        | catalogue, project, portal | Files that list known findings of the checks, each with a reason. A listed finding does not fail a check; [accepted findings](../mirage/docs/accepted-findings.md).                                                                                                           |
| `plainValues`             | catalogue, project         | Names of environment variables and site settings that a person reviewed: their values are no secrets, so a capture of the hosted site may keep them as text.                                                                                                                  |
| `hostedData`              | catalogue                  | Rows that capture-data may read from the hosted environment, by dataset: tables with their columns, and the file a start takes the rows from.                                                                                                                                 |
| `platform`                | catalogue, project, portal | Platform settings, e.g. `{ QueryLinkEntityLimit: 50 }`; [configuration experiments](../mirage/docs/configuration-experiments.md).                                                                                                                                             |
| `pluginOutbound`          | catalogue, project         | Loopback HTTP policy and optional URL prefix rewrites for CLR plug-ins; `${origin}/` names the runtime itself. See [CLR plug-in HTTP](../mirage/docs/dataverse-plugins.md#clr-plug-in-http).                                                                                  |
| `publicOrigins`           | catalogue, portal, project | Exact `https` origins besides loopback under which your own gateway reaches the pages of the site, never its administration; [public names](../mirage/docs/runtime-identity.md#public-names-of-a-site).                                                                       |
| `webhookOrigins`          | catalogue, project         | Exact origins that registered web hooks may call besides loopback, such as `http://backend:8080`; [web hooks](../mirage/docs/dataverse-plugins.md#webhookorigins).                                                                                                            |
| `uploadedAssemblies`      | catalogue, project         | `clr` (default) or `placeholder`: the default mode of a registered plug-in step whose type is in an assembly with uploaded content; [uploaded assemblies](../mirage/docs/dataverse-plugins.md#uploaded-assemblies-run-by-default).                                            |
| `pluginAssemblyBuilds`    | catalogue, project         | Folder of locally built plug-in assemblies, `<assembly name>.dll`, used instead of the exported Solution file when name, version and public key token match; [Solution steps](../mirage/docs/dataverse-plugins.md#registration).                                              |
| `pluginAssemblySources`   | catalogue, project         | C# folder, list or `{ folders, exclude, compare }` for stale DLL checks. Mix file-relative strings with `{ sourceRoot: ../SolutionA/src }` to [follow a checkout](../mirage/docs/dataverse-plugins.md#registration).                                                          |
| `pluginSandboxAssemblies` | catalogue, project         | Folder of assemblies the platform sandbox supplies (top-level `*.dll`), added to every uploaded or exported plug-in assembly's CLR runtime unless its package has the same file; [plug-in dependencies](../mirage/docs/dataverse-plugins.md).                                 |
| `dataverse`               | catalogue, project         | Simulated Dataverse Web API on its own loopback origin; [Dataverse API](../mirage/docs/dataverse-api.md).                                                                                                                                                                     |
| `runtime`                 | catalogue, project         | `power-pages`, `model-driven` or `dataverse-api`.                                                                                                                                                                                                                             |
| `simulation`              | catalogue, project         | `dry-run`, `simulation` or `deep`.                                                                                                                                                                                                                                            |
| `modelDriven`             | catalogue, project         | Model-driven host settings.                                                                                                                                                                                                                                                   |
| `environmentVariables`    | catalogue, project         | Local environment-variable values by schema name; `${origin}` names the runtime's own origin.                                                                                                                                                                                 |
| `implicitGrant`           | catalogue, project         | `signingKeys` of `{ privateKeyFile, thumbprint }`: your own PEM RSA keys for implicit grant tokens; [implicit grant tokens](../mirage/docs/sim-administration.md#implicit-grant-tokens).                                                                                      |
| `connections`             | catalogue, project         | Local connections by connection ID, or by logical name or connector for [chat and mail](../mirage/docs/messaging-and-outbox.md#connector-send-actions); [operations](../mirage/docs/operations.md).                                                                           |
| `secrets`                 | catalogue, project         | Secrets by `<vault>/<secret>`: an environment variable or a DPAPI-protected value, never a literal. Hashed in the runtime identity.                                                                                                                                           |
| `localServices`           | catalogue, project         | Declared local services that are probed, never started.                                                                                                                                                                                                                       |
| `providers`               | catalogue, project         | `storage`, `routes`, `messaging`, `outbox` and `azureEndpoints`; [storage providers](../mirage/docs/storage-providers.md), [messaging](../mirage/docs/messaging-and-outbox.md), [Azure SDK endpoints](../mirage/docs/azure-sdk-endpoints.md).                                 |
| `canvas`                  | catalogue, project         | Canvas surface switch (`enabled`) and project canvas sources (`sources`); [canvas apps](../mirage/docs/canvas-apps.md#setup-and-sources).                                                                                                                                     |
| `pcf`                     | catalogue, project         | PCF build outputs (`sources`), byte cap (`maxResourceBytes`, 8 MiB), React/Fluent UI files (`platformLibraries`), Liquid datasets (`liquidDatasetBinding`: `none` default, `view`); [PCF](../mirage/docs/code-components.md).                                                 |
| `codeApps`                | catalogue, project         | Code apps served under `/_apps/code/`; [code apps](../mirage/docs/code-apps.md).                                                                                                                                                                                              |

<!-- /settings-table -->

The host of CLR plug-ins is no setting: on Windows the environment variable `PAQVILO_CLR_RUNTIME=dotnet` runs them under
modern .NET instead of .NET Framework ([choosing the plug-in host](../mirage/docs/dataverse-plugins.md#choosing-the-plug-in-host)).

### When a project needs a setting

A new project needs `source`, an environment and, for Dataverse data, `solutionRoots`. Leave out every other setting until
its line below applies to you. The defaults are meant to stay.

| Setting                                         | State it when                                                                                                                                                                                 |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project`                                       | the site has a Mirage project file                                                                                                                                                            |
| `solutionRoots`                                 | the Solutions are not found beside the checkout, or only some of them count                                                                                                                   |
| `solutionOrder`                                 | two independent Solutions change the same component, and the listed order must decide                                                                                                         |
| `dataPacks`                                     | you have own data or rules                                                                                                                                                                    |
| `connectorScripts`                              | a custom connector has a `script.csx`                                                                                                                                                         |
| `port`                                          | two runtimes run at once, or a redirect address names a port                                                                                                                                  |
| `stateFile`                                     | you keep several states side by side                                                                                                                                                          |
| `browser`                                       | one project needs another browser or profile than the catalogue                                                                                                                               |
| `startupTimeout`                                | one phase of the start reports nothing for more than two minutes. A long start with progress needs no higher value                                                                            |
| `nodeHeapMb`                                    | the runtime ends with a full heap; [start commands and limits](#start-commands-and-limits)                                                                                                    |
| `preStart`                                      | a build must run before the start                                                                                                                                                             |
| `companionServices`                             | local code must run beside the runtime; [which keys a service needs](../mirage/docs/data-packs.md#which-keys-a-service-needs)                                                                 |
| `dotnetBuilds`                                  | a companion service runs a .NET project that must be built first; [example](../mirage/docs/companion-builds.md#example)                                                                       |
| `profiles`                                      | teams or tests start the same site with different data                                                                                                                                        |
| `operations`, `operationGroups`                 | the default mode of a flow, plug-in step or action does not fit                                                                                                                               |
| `preset`                                        | a pack or the project has a preset to start with                                                                                                                                              |
| `presetMode`                                    | local edits must survive a restart: `bootstrap`; [preset mode](#preset-mode)                                                                                                                  |
| `presetConfiguration`                           | the preset has a linked configuration that must apply too                                                                                                                                     |
| `confinePortalPages`                            | the export has addresses of real services that a local page must not reach                                                                                                                    |
| `externalAssets`, `externalFrameOrigins`        | a confined page needs an external asset or frame                                                                                                                                              |
| `localResources`                                | an external file must come from your disk, or a page without confinement must not load a telemetry service                                                                                    |
| `observed`                                      | you saw the site [behave differently](#observed-platform-behaviour) from the default                                                                                                          |
| `dataModel` and the other site facts            | the export does not record [this fact of the site](#declare-the-facts-of-each-site-first)                                                                                                     |
| `compat`, `head`                                | the site has its own version of a fallback, or a page needs a local help file                                                                                                                 |
| `render`                                        | one page needs more than a minute to render                                                                                                                                                   |
| `trace`, `logs`                                 | you analyse long runs. `/_sim/` changes tracing without a restart                                                                                                                             |
| `sourceMaps`                                    | a check compares served scripts byte by byte                                                                                                                                                  |
| `personaContexts`                               | a test uses more than four persona contexts at once                                                                                                                                           |
| `identityProvider`                              | the local sign-in page needs its own text, or new users must behave differently from the site's registration settings                                                                         |
| `deploymentProfiles`                            | values differ between environments                                                                                                                                                            |
| `plainValues`                                   | a capture of the hosted site keeps a value as a hash that you know is no secret; [secrets of a capture](../mirage/docs/hosted-comparison.md#values-that-nothing-proves-harmless)              |
| `hostedData`                                    | pages or plug-ins need rows that only the hosted site has; [rows from the hosted site](../mirage/docs/hosted-data.md)                                                                         |
| `platform`                                      | support or an administrator changed a limit of your organization; [join limits](../mirage/docs/configuration-experiments.md)                                                                  |
| `pluginAssemblyBuilds`, `pluginAssemblySources` | you debug your own plug-ins, and want to know when a build is stale                                                                                                                           |
| `pluginSandboxAssemblies`                       | a plug-in uses an assembly that its package does not have                                                                                                                                     |
| `pluginOutbound`                                | a plug-in calls an address that a local service answers                                                                                                                                       |
| `publicOrigins`                                 | another container must open the pages of the site                                                                                                                                             |
| `webhookOrigins`                                | a registered web hook must reach a service in another container                                                                                                                               |
| `uploadedAssemblies`                            | an uploaded plug-in cannot run locally: `placeholder`                                                                                                                                         |
| `dataverse`                                     | code outside the runtime calls the Web API. One `managedIdentities` entry is enough for a service with a managed identity; add `applications` only for a client that signs in with its own ID |
| `runtime`                                       | the project has no portal                                                                                                                                                                     |
| `simulation`                                    | a run must not keep its state                                                                                                                                                                 |
| `modelDriven`                                   | your own form scripts, commands or controls must run                                                                                                                                          |
| `environmentVariables`                          | a value differs locally from the Solution                                                                                                                                                     |
| `implicitGrant`                                 | a service checks portal tokens with a key you choose                                                                                                                                          |
| `connections`, `secrets`                        | a flow uses a vault, or a connector that does more than send a message                                                                                                                        |
| `localServices`                                 | a service that runs already must be checked                                                                                                                                                   |
| `providers`                                     | files, queues or Azure SDK calls need a provider other than the built-in one                                                                                                                  |
| `canvas`, `codeApps`, `pcf`                     | an app or control is built outside a Solution                                                                                                                                                 |
| `analysis.limits`                               | an analysis is incomplete and names a ceiling in `exhaustedLimits`                                                                                                                            |
| `analysis.failOnRules`                          | a gate has to fail on a rule whose severity is below its `--fail-on`, such as a new literal secret                                                                                            |

#### Paths

A path starts at the folder of the file that states it. `{ sourceRoot: <path> }` starts at the selected checkout instead, so
it follows `PAQVILO_REPO` and `--repo`. Three settings start at the checkout in both forms or as plain text: `source`,
`solutionRoots` and `observed.pluginSources.root`. In `solutionRoots` you can write `{ sourceRoot: ../solutions/Core }` to
make that visible; `../solutions/Core` means the same. In a project file, `solutions` starts at that file.

#### Preset mode

`always`, the default, applies the preset at each start and drops local edits. `bootstrap` applies it to a new state only. A
[startup profile](../mirage/docs/data-packs.md#startup-profiles) always starts with `bootstrap`, because it adds its
datasets to a kept state. A `presetMode: always` of the site or project then has no effect, and
`PRESET_MODE_REPLACED_BY_PROFILE` says so in `mirage preflight` and at the start. Pass `--preset-mode always` to reset the
data with a profile.

We advise `presetMode: bootstrap` for a site on which people edit data by hand.

### Start commands and limits

```yaml
mirage:
  startupTimeout: 300000
  nodeHeapMb: 8192
  preStart:
    - [npm, run, build:plugins]
    - [node, scripts/generate-pack.mjs]
  profiles:
    large-data:
      nodeHeapMb: 16384
    no-build:
      preStart: []
```

These settings belong to the command that starts the runtime. A [startup profile](../mirage/docs/data-packs.md#startup-profiles)
can set each of them. A profile wins over the project file, which wins over the catalogue site. The options
`--startup-timeout`, `--node-heap` and `--no-pre-start` win over all of them.

`preStart` runs trusted code, like `companionServices`. Each command is a list of arguments and runs without a shell, in
the folder of the file that declares it, with the environment of the calling command. `mirage start` and `mirage dev`
run the commands in order before they read the Solution sources, also when a runtime is already running. The portal
source folder of a catalogue site must exist beforehand; a project's sources can be created by a command. When a command
fails, nothing starts and the error shows the end of its output. The whole output is in the startup log that the error
names. Services that a killed runtime left behind are ended before the first command. The commands do not count against
`startupTimeout`. To compile plug-ins, use
[`paqvilo mirage plugins build`](../mirage/docs/dataverse-plugins.md#build-the-assemblies) as a start command. For the .NET project
of a companion service, declare [`dotnetBuilds`](../mirage/docs/companion-builds.md) instead of a command. A start that is killed takes the running command with it. `mirage serve` and `mirage preflight` do not
run them.

A command can also be an object. With `inputs` and `outputs` it runs only when it is needed:

```yaml
mirage:
  preStart:
    - command: [node, scripts/generate-pack.mjs]
      inputs: [scripts/generate-pack.mjs, seeds, '!seeds/**/*.md']
      outputs: [generated/pack.mjs]
      passEnv: [SEED_FEED_TOKEN]
```

| Field      | Value                                                                                                                                                                                                                             |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`  | The list of arguments. Required.                                                                                                                                                                                                  |
| `inputs`   | Files, folders with all they contain, and patterns with `*`, `**` and `?`. A leading `!` leaves files out. `{ sourceRoot: <path> }` [starts at the checkout](#inputs-in-a-checkout).                                              |
| `outputs`  | Files and folders that the command writes. Required with `inputs`, and never counted as inputs.                                                                                                                                   |
| `passEnv`  | Names of variables that the command needs, from the calling environment or else from the `.env` file beside the file that declares it. The same names are refused as for [companion services](../mirage/docs/azure-functions.md). |
| `plainEnv` | Names in `passEnv` whose values may stay readable in the startup log. The other values are masked before a line is written there, and in error messages.                                                                          |

Paths are relative to the file that declares the command. The command is skipped when the content of its inputs, its
arguments and its passed values are those of its last finished run and every output exists. An empty output folder counts
as missing. Timestamps do not matter. `.git`, `.paqvilo` and `node_modules` folders inside an input folder are not read. An
input path without a file is an error, and so is a command that ends without one of its outputs. The record of the last
run is in the ignored `.paqvilo/pre-start/` folder beside the file that declares the command.

When two starts need the same outputs at once, one runs the command and the other waits, then skips it. The start lists
each command with `ran` or `skipped` and the reason, also as `preStart` in `--json`. `mirage inspect` reports as `preStart`
what a start would do, without running anything: `always`, `current`, `needed`, or `unknown` when an input is missing.
A command without `inputs` and `outputs` runs at every start. Declare every file the command reads: a change in a file
that is not declared does not run it again.

#### Inputs in a checkout

A command often reads sources that lie in another place on every machine, for example C# plug-in projects in the portal
or Solution checkout. Write such an input as `{ sourceRoot: <path> }`:

```yaml
mirage:
  preStart:
    - command: [node, scripts/build-plugins.mjs]
      inputs:
        - scripts/build-plugins.mjs
        - { sourceRoot: src/Plugins }
        - { sourceRoot: '!src/Plugins/**/bin' }
        - { sourceRoot: '!src/Plugins/**/obj' }
      outputs: [generated/plugins]
```

The path starts at the selected checkout: `--repo`, else `PAQVILO_REPO` from the environment or `.env`, else the
`sourceRoot` of the personal or shared catalogue. This is so in a catalogue, in a project file and in a startup
profile. The path is relative, takes the same patterns as other inputs and a leading `!`, and may start with `..` for a
checkout beside the source root, as `pluginAssemblySources` does. Only files below the folder that the entry names are
read: a link that leads outside it is an error. `outputs` stay relative to the declaring file. The command gets no resolved
path and does not see the `--repo` of the start: set `PAQVILO_REPO` when the command itself has to follow the checkout.
Selecting another checkout runs the command again.

`nodeHeapMb` is the old space limit of the runtime process that `mirage start`, `dev` and `serve` start, and of
`mirage preflight`, which loads the same sources. Size it from the
[table sizes](../mirage/docs/runtime-performance.md#table-sizes-and-heap) of your data. Without it Node's own limit
applies, or the one in `NODE_OPTIONS`:

```sh
NODE_OPTIONS=--max-old-space-size=8192 npx paqvilo mirage start
```

A simulator embedded in your own process, such as a test runner, uses the heap of that process. Set `NODE_OPTIONS` for
that process, or pass `--max-old-space-size` to its `node` command.

Sites of a [shared organization](../mirage/docs/toolkit-integration.md#shared-organizations) run in one process. It uses
the largest of their limits and runs each distinct command once.

### Local assets and compatibility

```yaml
mirage:
  compat:
    jqueryReadyBeforeLoad: true
  head:
    stylesheets: [./local/extra.css]
    scripts: [./local/flags.js]
```

Head files must stay inside the catalogue directory after resolving symlinks. They are served under `/_sim-local/head/`
before platform and authored scripts, and doctor, status and page diagnostics mark them local-only; exports are never
edited.

`jqueryReadyBeforeLoad` defaults to `false`. Enable it on a portal whose `window.load` handlers depend on work
queued by jQuery 3's `$(document).ready(...)`. Restart any portal running the earlier version that always waited for
jQuery ready callbacks. For an embedded simulator pass
`createSimulator({ sourceDir, compat: { jqueryReadyBeforeLoad: true } })`. See
[form load ordering](../mirage/docs/forms-lists-parity.md) for what the browser waits for.

#### Footer over the page content

A local page keeps the layout of its sources. When the footer covers a control or text at the end of the page, as a footer
with a fixed height can in a narrow window, the local page shows the same defect as the live page. The browser reports it,
and Mirage lists the finding `PAGE_FOOTER_OVERLAP` with its other findings: in the administration and in
`GET /_sim/api/diagnostics`. It names the page (`path`), the covered element (`selector`), the `footer`, how much is covered
(`coveredPixels`, the height, and `coveredPercent`, the share of the area) and the `width` of the window. Each page and
element has one entry with a `count`, and one load reports at most five elements. Empty space, hidden elements and dialogs
do not count. Neither does content that scrolling brings out from under a fixed footer. The check changes nothing on the
page.

| `compat.footerSpacing` | Footer                                            | Finding |
| ---------------------- | ------------------------------------------------- | ------- |
| not set                | As in the sources                                 | yes     |
| `true`                 | Moved below the content while it covers a control | no      |
| `false`                | As in the sources                                 | no      |

Most projects need no value. First check the page of the finding at the same width on the live site. If the live footer
covers the element too, correct the styles in the sources. If it does not, a stylesheet of the live page is missing
locally: [capture the platform styles](../mirage/docs/platform-resources.md) or add the file under `head`. Set `true` only
when the content must be usable locally before the styles are corrected, and remove it afterwards, because it hides the
defect. Set `false` only when the overlap is intended and the finding disturbs.

#### Other fallbacks

The other `compat` booleans are `dateFormat`, `dateTimePicker`, `bootstrapPlugins`, `jqueryUiDialog`,
`jqueryUiWidgets`, `blockUi`, `entityGrid`, `platformApp` and `webForms`. Each stands in for a script that the live page
loads from the platform, so they are on by default. `false` removes that fallback from toolkit
injection and local platform bundles; authored and captured scripts keep their own behaviour. See
[platform resources](../mirage/docs/platform-resources.md) for shell capture.

## Observed platform behaviour

### Declare the facts of each site first

Three facts about a site decide most of its behaviour. Mirage reads them from the export. Where the export records none,
declare them next to `observed`, at the catalogue site or at the portal of a project file:

| Setting              | The export records it as                                         | When neither says it                                      | What it selects                                                                                                                                                             | Settings that matter only with it                                                                                                                           |
| -------------------- | ---------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dataModel`          | `mspp_` names or site components of a Solution                   | `standard` with `adx_` names, `enhanced` with short names | The tables of the site content and of web role membership, the page layouts, content access levels, whether a Self permission filters a contact that `{% fetchxml %}` joins | `knowledgeEntitiesContentAccess`: `unfiltered` is recorded on an `enhanced` site only. [Two defaults](#what-the-platform-facts-select) follow a known value |
| `authorizationModel` | `enhancedauthorization` of the site record; only 3 is `enhanced` | `standard`                                                | [Enhanced authorization](../mirage/docs/dataverse-parity.md#enhanced-authorization): the Dataverse user of a visitor, column security, Custom Access                        | `enhancedReadGrants`, `recordFilterDelaySeconds`: only `enhanced`                                                                                           |
| `bootstrapVersion`   | The site setting `Site/BootstrapV5Enabled`                       | `3`                                                       | The platform scripts and styles, the markup of forms, lists, dialogs and breadcrumbs                                                                                        | `bootstrapStylesheet: platform` links the file of this version. The workflow links that `executeWorkflowAccess: list-action` accepts are drawn on `5` only  |

```yaml
sites:
  classic:
    source: classic-portal
    environments: { dev: https://classic-dev.example.com }
    mirage: { dataModel: standard, bootstrapVersion: 3 }
  modern:
    source: modern-portal
    environments: { dev: https://modern-dev.example.com }
    mirage: { dataModel: enhanced, authorizationModel: enhanced, bootstrapVersion: 5 }
```

- Each portal has its own facts, also when several portals run in one organization.
- The export wins over a declaration that contradicts it. The finding is `DATA_MODEL_OVERRIDE_IGNORED`,
  `AUTHORIZATION_MODEL_OVERRIDE_IGNORED` or `BOOTSTRAP_VERSION_OVERRIDE_IGNORED`.
- A declared fact selects behaviour, and a value of `observed` still wins over it. The value in the third column, when
  neither says it, selects no default of `observed`.
- An empty `enhancedauthorization` or `Site/BootstrapV5Enabled` in the export records nothing, so the declaration applies.
- `mirage inspect`, `mirage preflight`, `lense doctor` and **Runtime state** in `/_sim/` show each fact with its source:
  `export`, `configured` (declared) or `default`. A value that was changed in the running preview is `local state`. The
  JSON reports have them as `platformFacts`.
- When `Site/BootstrapV5Enabled` is bound to an environment variable, offline reports show `unknown`
  (`value: null`, `source: environment variable`). The runtime reports the version after binding, or the default
  when the variable is missing. A secret binding stays unknown. Reports withhold findings that depend on an
  unread or secret site setting, including HTTP headers and the mobile list layout.

#### Which data model does your site use?

`pac pages download` writes the same `adx_` names for both data models, and no name or file in such an export is proven to
tell them apart. So declare `dataModel`, above all for a site with the enhanced one. To find it, use one of these
([Microsoft Learn](https://learn.microsoft.com/power-pages/admin/enhanced-data-model#determine-whether-your-site-uses-the-standard-or-enhanced-data-model)):

- Power Platform admin center: **Resources** > **Power Pages sites**, select the site, then **Manage**. **Site Details**
  has the field **Data Model**.
- Power Pages design studio: the **Setup** workspace shows the data model.
- The model-driven app that manages the site is **Portal Management** for the standard data model and **Power Pages
  Management** for the enhanced one.
- `pac pages list -v` names the data model of each site (Power Platform CLI 1.22.4 or later).

Without a declaration Mirage reads the tables of an `adx_` export as the standard data model, and the
[defaults that follow the data model](#what-the-platform-facts-select) are not applied. `mirage inspect`,
`mirage preflight` and `lense doctor` then report `DATA_MODEL_NOT_DECLARED` once, with the values that a declaration of
either model would select. A running site does not repeat it. In [Setup](setup.md), choose the data model where you add a
website or under **Exported files**.

### What the platform facts select

Some defaults of `observed` follow a fact, because sites of both kinds were recorded and answered differently. The order
is: the general default, then what the facts of the portal select, then your own `observed` value (catalogue, then portal
of the project file).

A fact selects a default only when it is known: you declared it, or the export records it. A value that Mirage only
assumes (source `default` in the reports) selects nothing, because it can be wrong for the site.

| Setting               | Not declared | `dataModel: standard` | `dataModel: enhanced` | Evidence                                                                                                                                                                    |
| --------------------- | ------------ | --------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webFileLastModified` | `none`       | `content`             | `none`                | Standard: 17 of 17 web files of 2 sites have a Last-Modified. Enhanced: 0 of 498 answers of 6 sites have one.                                                               |
| `webFileMimeCharset`  | `source`     | `utf8`                | `source`              | Standard: 17 of 17 web files of 2 sites have a UTF-8 charset, 9 of them images or binary files. Enhanced: 22 of 22 stylesheets and 0 of 75 other files of 6 sites have one. |

That the data model is the reason is inferred: the two standard sites belong to one organisation, and the six enhanced ones
are template sites. Compare one image of your site, and set `observed` if it answers otherwise.

The search page is inferred with less. Without `searchPage`, Mirage shows keyword search on a site with the standard data
model and the search summary on one with the enhanced model. But the two recorded standard sites disagree, and search with
generative AI is the likely switch, which an export does not show. So the reports keep this default apart: `platformFacts`
has it under `infers` and not under `selects`, and `lense doctor --settings` marks it as inferred, each with the evidence.
The site setting `Search/EnableGenerativeAI` with the value `false` gives keyword search on both data models, whatever
`searchPage` says. The default follows the data model in force, also an assumed one. Set `searchPage` after you looked at
the search page of your site.

The reports name the selected values and each `observed` value that replaces one. An `observed` value that equals the
selected default gets `OBSERVED_VALUE_REDUNDANT`.

`authorizationModel` and `bootstrapVersion` select no default of `observed`. These settings also differ between recorded
sites, and stay a choice of each site:

| Setting                       | Why no fact selects it                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `bootstrapStylesheet`         | The reason is known and is not a fact of the site: the web file is inactive on the hosted site, which the export does not record            |
| `gridDisableSorting`          | Two sites differ. It can be the site or the kind of view                                                                                    |
| `pageControlListMobileView`   | Two environments of the same Bootstrap 3 site differ on the same list without a horizontal scrolling setting                                |
| `odataGlobalGrantParentPaths` | The recorded sites differ, also on the same kind of table: one answered 501 for notes under a Global Read permission, another gave the rows |
| `webApiRequestBody`           | The default is stricter than the recorded sites on purpose                                                                                  |

A new row needs recordings of sites of both kinds that answer differently. Without them the behaviour stays an `observed`
setting. The rows are in `mirage/lib/platform-facts.mjs`, each with its evidence.

### Settings for one behaviour

`observed` records behaviour an export does not contain. What every recorded site does is the default and needs no setting:
set a value only for a site that you saw answering otherwise, and do not copy another site's observations. Omitted settings
keep their defaults. Observations do not grant access, execute CLR assemblies or prove whole-response parity. The tables
below name every setting; the values are validated in `mirage/lib/project-config.mjs`, and the form, Liquid, query and
plug-in contracts live in the [Mirage reference](../mirage/docs/README.md).

```yaml
observed:
  siteVisibility: private # Site visibility in the admin center
  customErrors: disabled # Disable custom errors in the admin center
```

To note where you saw a behaviour, write a YAML comment. Earlier versions required an `evidence` text in `observed`,
in some of its entries and in `platform`, and accepted one in `connections`. The text has no effect. A file that still
has it loads. One information diagnostic, `CONFIG_EVIDENCE_UNUSED`, names the places, also in `lense doctor`,
`mirage preflight` and `mirage inspect`. Delete the texts, or turn them into comments.

A value that states the default behaviour is reported once as the information diagnostic `OBSERVED_VALUE_REDUNDANT`, also by
`mirage inspect`, `mirage preflight` and `lense doctor`, so it can be removed. So is a value of `bootstrapStylesheet` that the export already gives, one that [a platform fact](#what-the-platform-facts-select) already
selects, and an entry of `headers` that a site setting of the export or a default already decides. A default that replaces another value of `defaults.mirage.observed` is not reported.

`enhancedReadGrants` and `recordFilterDelaySeconds` act only with enhanced authorization. With another
[authorization model](#declare-the-facts-of-each-site-first), `mirage inspect`, `mirage preflight`, `lense doctor` and the running portal report each of them as
`OBSERVED_VALUE_NOT_USED`. The finding names the active deployment profile, the value of the fact and where it comes from.
Keep the value if another profile of the site uses it.

A standalone runtime (`model-driven` or `dataverse-api`) applies the settings that act without a request of a site, as a portal
does for its organization: `businessLogicOwnership`, `canvasDisplay`, `pluginSources`, `sdkMessages`,
`sharePointIntegration`, `webApiGlobalMetadataVersion`, `portalApplicationUser`, `portalApplicationUserId` and those whose name
begins with `dataverse`. The Dataverse Web API and `Xrm.WebApi` in a model-driven app answer with the same values.

### A value for one deployment profile

Two environments of a site can answer differently, for example when only production sends a header. Write such a value
under `observed.profiles.<deployment profile>`. The key is the ID of a
[deployment profile](../mirage/docs/deployment-profiles.md) of the site:

```yaml
observed:
  loginPath: /SignIn
  headers:
    page: { x-site: orders }
  profiles:
    dev:
      loginPath: /dev-signin
    staging:
      headers:
        page: { x-site: null, x-stage: staging }
```

- The values of the active profile lie over those of the site. Mappings are merged, a list or a value replaces, and `null`
  removes the value of the site. Without an active profile only the values of the site count.
- A profile that [extends another](../mirage/docs/deployment-profiles.md#extend-a-profile) also takes the `observed`
  values of its parents. Its own values win.
- A rule between two settings, such as `corsPages` with `siteVisibility: public`, is checked on the merged values of each
  profile. A profile can so state one of them and take the other from its parent or from the site.
- An environment that differs only in `observed` needs no file: declare its profile as `dev: {}`.
- The full order is: the general default, what [the platform facts](#what-the-platform-facts-select) select, `observed`
  of the site, `observed` of the profile.
- `observed.profiles` is accepted wherever `observed` is: at a catalogue site, in a project file and in a `portals` entry.
  An unknown profile ID is refused, and the message names the known ones.
- `OBSERVED_VALUE_REDUNDANT` and the other findings judge the values of the active profile and name the place of the value,
  such as `observed.profiles.dev.loginPath`. A profile value that repeats the one of the site is redundant too. A value that
  replaces another one for the same profile, from the shared file, `organizations` or `defaults`, is not.
- `siteVisibility: public` is not reported as redundant while any profile that takes the value needs it, for `corsPages` or
  `contentDeliveryNetwork`. Where the export decides a header or the stylesheet, only the export with the active profile was
  read, so the finding names the other profiles to check before you delete the value.
- `mirage inspect`, `mirage preflight`, `lense doctor`, Setup and `/_sim/` → **Runtime state** list the values of each
  profile and say which profile is active.
- A runtime reads `observed` when it starts. After a switch to a profile with other values, `/_sim/` reports
  `OBSERVED_SETTINGS_RESTART_REQUIRED` with the names of the settings, and the runtime keeps all the old values until you
  restart it. The answer of the switch has the names in `observed.restartRequired` and the reason in
  `observed.restartReason`, which the administration page shows. A setting that nothing reads on this site, or a value that only
  states what the default, the data model or the export already gives, asks for no restart.
- `mirage start` does not reuse a runtime whose profiles now have other values, also when only the `extends` of a profile or
  a value of a parent changed. Stop the runtime, then start it again. Setup and `mirage status` ask for a restart by the same
  comparison, which also covers the origin of the environment and the other websites of a shared organization.

### Which settings does your project need?

`paqvilo lense doctor --site <site> --settings` lists the settings in force, where each one comes from, and what applies when
you delete it. For each declaration Doctor resolves and checks the whole configuration again without it, in memory:

- The line names the other settings that then act differently.
- If a start would refuse the rest, the line says to keep the declaration, with the reason. An example is
  `siteVisibility: public` beside `corsPages`.
- A `null` that hides a value of `organizations` or `defaults` is a declaration too. The line names what it hides.
- A declaration of the personal file is shown as `paqvilo.config.local.yml: sites.…`. Without it, the value of the shared
  file applies.
- A value that is declared but not used on this site has the value in force beside it.
- The `platform` values that Mirage only keeps are in a list of their own.

A normal project needs none of them: without a setting, Mirage answers as the recorded sites do, except where it is stricter
or clearer on purpose. The five tables name every setting once. "Recorded" counts the sites or environments on which the
behaviour was seen, so "1 site" is weaker evidence than "3 sites". Set a value only after the check in the last column, on
your own site.

#### Facts about your site that no export holds

| Setting                           | Default                        | Recorded                              | When you need it                                                                                                                                                                                                              | Check before you set it                                                                                             |
| --------------------------------- | ------------------------------ | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `anonymousDataAccess`             | `allowed`                      | Setting of the tenant                 | The tenant control **Disable anonymous access** is on                                                                                                                                                                         | The tenant's governance settings                                                                                    |
| `azureAdAuthority`                | from the export                | Setting of the site                   | The export has no authority for the built-in Microsoft Entra provider, because the site uses the default one                                                                                                                  | The address of the sign-in form: it names your tenant                                                               |
| `businessLogicOwnership`          | derived                        | Data of the environment               | Mirage cannot tell who owns a plug-in, a flow or a rule                                                                                                                                                                       | The solution of the component                                                                                       |
| `canvasDisplay`                   | from the app                   | Data of the app                       | A canvas app has another design size than its file says                                                                                                                                                                       | The app's display settings                                                                                          |
| `codeComponents`                  | from the export                | Data of the solution                  | The export names a code component by its ID only                                                                                                                                                                              | The component's schema name in the solution                                                                         |
| `contentDeliveryNetwork`          | `disabled`                     | Setting of the admin center           | The site uses the content delivery network or Azure Front Door                                                                                                                                                                | The admin center, and the cache headers of a web file                                                               |
| `corsPages`                       | none                           | Differs by site                       | Another origin reads pages of a public site                                                                                                                                                                                   | The CORS headers of the page                                                                                        |
| `customErrors`                    | `enabled`                      | 1 site, both values                   | **Disable custom errors** is on in the admin center                                                                                                                                                                           | The admin center                                                                                                    |
| `dataverseAttributeErrorContexts` | none                           | Data of the environment               | A test compares the exact text of a missing column                                                                                                                                                                            | The answer of the environment                                                                                       |
| `defaultContentSecurityPolicy`    | `none`                         | 5 sites have `platform`               | Sites created after November 10, 2025 send a default policy. The export does not show the date                                                                                                                                | The `Content-Security-Policy` header, when the site has no such site setting                                        |
| `firewall`                        | none                           | Setting of the admin center           | The site has a web application firewall                                                                                                                                                                                       | `readPowerPagesEdge`, or the admin center                                                                           |
| `formSubmissionErrorMessage`      | the platform's text            | Differs by site                       | The site shows its own text when a form cannot be saved                                                                                                                                                                       | The message after a failed save                                                                                     |
| `headers`                         | none                           | Differs by site                       | A proxy, a gateway or a service that is switched on in the admin center adds response headers that no site setting names, such as [the origin of Power BI](../mirage/docs/http-headers.md#headers-that-no-site-setting-names) | The response headers of a page, a web file and a Web API answer, each requested with and without an `Origin` header |
| `ipRestrictions`                  | none                           | Setting of the admin center           | The site has an IP allow list                                                                                                                                                                                                 | `readPowerPagesEdge`, or the admin center                                                                           |
| `pluginSources`                   | found by name                  | Data of the project                   | The C# source of a plug-in stands outside the usual folders                                                                                                                                                                   | The path of the source file                                                                                         |
| `portalApplicationUser`           | a local name                   | Every site has its own                | A test reads the name in Created By                                                                                                                                                                                           | Created By of a row that the site created                                                                           |
| `portalApplicationUserId`         | a local ID                     | Every site has its own                | A plug-in or query compares the ID of the application user                                                                                                                                                                    | The system user with that name                                                                                      |
| `portalId`                        | the website ID                 | Every site has its own                | The page, a flow or an API that checks `scp` uses the portal ID                                                                                                                                                               | The portal ID in the admin center                                                                                   |
| `portalQueryTimeZone`             | the zone of the local settings | 1 site                                | Queries compare dates in the zone of the visitor's browser                                                                                                                                                                    | A query with `today` near midnight                                                                                  |
| `powerBiOutput`                   | `placeholder`                  | 3 sites, all with the integration off | Power BI integration is off: the site then prints nothing where the tag stands (`empty`)                                                                                                                                      | Whether Power BI is enabled for the site in the admin center                                                        |
| `profiles`                        | none                           | Differs by environment                | One environment of the site answers otherwise than another: [a value for one deployment profile](#a-value-for-one-deployment-profile)                                                                                         | The answers of both environments                                                                                    |
| `sdkMessages`                     | from the export                | Data of the environment               | A step names a message by an ID that the solution does not hold                                                                                                                                                               | `sdkmessages` of the environment                                                                                    |
| `serverLogicTimeout`              | the exported limit             | 1 site                                | The site stops server logic earlier than its setting says                                                                                                                                                                     | The time of a run that is stopped                                                                                   |
| `sharePointIntegration`           | `storage`                      | 1 environment has `off`               | SharePoint integration is off in the environment although the project has a storage route                                                                                                                                     | The environment's document management settings                                                                      |
| `siteUserGenerativeAi`            | `enabled`                      | Setting of the tenant                 | The Copilot hub blocks AI for site users                                                                                                                                                                                      | The answer 400 `90041001` of the summary API                                                                        |
| `siteVisibility`                  | `public`                       | Setting of the admin center           | The site is private in the admin center                                                                                                                                                                                       | Site visibility in the admin center                                                                                 |
| `strictTransportSecurity`         | none                           | 3 sites send it                       | The site sends HSTS. Mirage sends it on loopback only when you state it                                                                                                                                                       | The `Strict-Transport-Security` header                                                                              |
| `webApiGlobalMetadataVersion`     | a local number                 | Data of the environment               | A test compares an ETag of the metadata                                                                                                                                                                                       | The `$metadata` ETag                                                                                                |
| `webApiReadCache`                 | off                            | 2 sites have a cache                  | Hosted sites repeat an equal read from a cache for 195 seconds or more. Mirage always reads fresh rows, because a test would see old rows                                                                                     | Only for a test of the cache                                                                                        |

#### Recorded sites differ, and the reason is known

| Setting                   | Default      | Recorded                                 | What makes the difference                                                                                                    | Check before you set it                               |
| ------------------------- | ------------ | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `listODataFeeds`          | `removed`    | Announced by Microsoft                   | The feeds are being removed; a site can still have them                                                                      | `/_odata/` of the site                                |
| `rollupCreateState`       | `calculated` | 1 environment, both values               | A column saved by the classic rollup designer starts as not calculated; one created through the Web API starts as calculated | The `_state` column of a new row                      |
| `webApiEntityDefinitions` | `refused`    | 3 sites; 1 answered before December 2026 | The platform changed                                                                                                         | `context.utils.getEntityMetadata` in a code component |

#### Recorded sites differ, or too few are recorded, and the reason is not known

Compare one request or one page with your site before you set such a value.

| Setting                              | Default                       | Recorded                                                                                                                                                     | What is known                                                                                                                                                                                                                                                                                                                                                                                                                                 | Check before you set it                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bootstrapStylesheet`                | from the export               | 7 sites link the web file, on Bootstrap 3 and 5, all with the enhanced data model; 1 Bootstrap 3 site with the standard data model links the platform's file | The export decides on every recorded site with the enhanced data model: [the rule](../mirage/docs/platform-resources.md#fallback-styles). On the one site that differs the web file is inactive on the hosted site (2026-12-31, read from its Dataverse row), and its export does not record that state: the site and the export differ, not the rule. The data model, `Site/BootstrapV5Enabled` and the content of the file do not decide it | The first stylesheet link in the page source of the home page. `/css/bootstrap.min.css` although the export has a web file `bootstrap.min.css` of the home page and there is no snippet `Head/Bootstrap`: the file is probably inactive on the site. Export it again, or set `platform`. Otherwise leave it out                                                                                                 |
| `enhancedReadGrants`                 | inferred from permissions     | Enhanced sites can lack generated grants                                                                                                                     | Missing or invalid Read filters can restrict a web role                                                                                                                                                                                                                                                                                                                                                                                       | The mapped role's Read privileges and linked record filters after propagation                                                                                                                                                                                                                                                                                                                                   |
| `fetchPreOperationSerialization`     | none                          | 1 site                                                                                                                                                       | It changes the text of the query between two plug-in stages                                                                                                                                                                                                                                                                                                                                                                                   | The query that your plug-in receives                                                                                                                                                                                                                                                                                                                                                                            |
| `formSubmissionErrorMarkup`          | not set: danger paragraph     | Sites differ                                                                                                                                                 | Not known yet                                                                                                                                                                                                                                                                                                                                                                                                                                 | The message panel after a failed save                                                                                                                                                                                                                                                                                                                                                                           |
| `gridDisableSorting`                 | `honoured`                    | 1 site has `honoured`, on a view of the platform; 1 has `ignored`, on three views in subgrids of basic forms                                                 | Not known: whether the site or the kind of view makes the difference. The site with `ignored` has Bootstrap 3 and the standard data model; its header markup has sort links for those columns. No export shows it                                                                                                                                                                                                                             | Only for a view with `disableSorting="1"` on a column. Click the header of that column online: if the rows change their order, set `ignored`                                                                                                                                                                                                                                                                    |
| `liquidEditableMetadata`             | `minimal`                     | 1 site has `observed`                                                                                                                                        | Not known yet. One site only                                                                                                                                                                                                                                                                                                                                                                                                                  | The markup of an editable field of the current page for an editor, such as `{% editable page 'adx_copy' %}`                                                                                                                                                                                                                                                                                                     |
| `liquidObjectCompatibility`          | `dotliquid`                   | 1 site has parts of `observed`; later recordings differ                                                                                                      | Not known yet. The recordings disagree about missing keys of `entities` and about `user.name`                                                                                                                                                                                                                                                                                                                                                 | The output of these expressions on a page of your site                                                                                                                                                                                                                                                                                                                                                          |
| `liquidRuntimeCompatibility`         | `dotliquid`                   | 1 site has `observed`                                                                                                                                        | Not known yet. One site only, and other templates were not compared                                                                                                                                                                                                                                                                                                                                                                           | The text of a Liquid error on your site                                                                                                                                                                                                                                                                                                                                                                         |
| `nativeNumberCultures`               | `captured`                    | 1 site, en-US and de-DE                                                                                                                                      | Other page languages are not recorded                                                                                                                                                                                                                                                                                                                                                                                                         | A number box in the page language                                                                                                                                                                                                                                                                                                                                                                               |
| `odataGlobalGrantParentPaths`        | `unbound`                     | 3 sites have `unbound`, on ordinary tables, in a recording of 2026-12-31 on notes (`annotation`) too; 1 has `nested-lookup-error`, on notes                  | Not known: what makes that one site differ. The value applies to every table                                                                                                                                                                                                                                                                                                                                                                  | Only for a visitor with a Global Read permission on a table and also a Parent permission on it whose path has four or more lookups (a Contact permission at the top counts as one more). Without a Global Read permission the path alone decides, and the setting has no effect. Read the list with `/_api/<entity set>?$select=<column>`: 501 with `0x8006088a` needs `nested-lookup-error`, 200 needs nothing |
| `odataPermissionGrantOrder`          | the order of the export       | 1 site                                                                                                                                                       | As `tablePermissionGrantOrder`, for OData                                                                                                                                                                                                                                                                                                                                                                                                     | The query that your plug-in receives                                                                                                                                                                                                                                                                                                                                                                            |
| `odataPermissionQueryPipeline`       | `modeled`                     | 1 site has `native-classic`                                                                                                                                  | The 501 of [long Parent paths](../mirage/docs/dataverse-parity.md#long-parent-paths-in-a-web-api-list) does not depend on it; `native-classic` also refuses other nested reads                                                                                                                                                                                                                                                                | The portal response and the query that your plug-in receives                                                                                                                                                                                                                                                                                                                                                    |
| `odataSameTableParentAnchor`         | off                           | 1 site                                                                                                                                                       | Only with `odataPermissionQueryPipeline: native-classic`                                                                                                                                                                                                                                                                                                                                                                                      | The query that your plug-in receives                                                                                                                                                                                                                                                                                                                                                                            |
| `pageControlListMobileView`          | `scroll`                      | Two environments of one Bootstrap 3 site, one with `scroll` and one with `fold`                                                                              | The same page control list has different mobile view flags. Neither environment has the site setting `Grid/MobileView/EnableHorizontalScroll`. An explicit site setting takes precedence.                                                                                                                                                                                                                                                     | On a Bootstrap 3 page control list, set `fold` for the deployment profile where the grid has `data-mobile-view-enabled="true"` and the table has `table-fluid`.                                                                                                                                                                                                                                                 |
| `parentScopeUnboundCreate`           | admitted below an active root | 2 sites                                                                                                                                                      | One site admits the row below a Contact permission and one does not                                                                                                                                                                                                                                                                                                                                                                           | A create of a child without its parent                                                                                                                                                                                                                                                                                                                                                                          |
| `portalFetchLookupDisplayProjection` | off                           | No recording found                                                                                                                                           | Not known yet                                                                                                                                                                                                                                                                                                                                                                                                                                 | A query for a lookup and its name column                                                                                                                                                                                                                                                                                                                                                                        |
| `searchPage`                         | from the data model           | 2 sites with the standard data model: 1 has `keyword`, 1 has `summary`; all with the enhanced one have `summary`                                             | Search with generative AI is a switch of the design studio and the tenant, which an export does not show. That it decides is likely, not recorded; `Search/EnableGenerativeAI` false gives `keyword` on both                                                                                                                                                                                                                                  | The source of `/search/`: `handlebars-search-container` or `pages-search-summary`                                                                                                                                                                                                                                                                                                                               |
| `serverLogicCollectionActionErrors`  | none                          | 1 site                                                                                                                                                       | Not known yet                                                                                                                                                                                                                                                                                                                                                                                                                                 | The action in server logic                                                                                                                                                                                                                                                                                                                                                                                      |
| `serverLogicParentODataError`        | none                          | 1 site                                                                                                                                                       | Not known yet                                                                                                                                                                                                                                                                                                                                                                                                                                 | The read of the child table in server logic                                                                                                                                                                                                                                                                                                                                                                     |
| `tablePermissionGrantOrder`          | the order of the export       | 1 site                                                                                                                                                       | Dataverse orders equal permissions by a value that no export holds                                                                                                                                                                                                                                                                                                                                                                            | The query that your plug-in receives                                                                                                                                                                                                                                                                                                                                                                            |
| `tablePermissionQueryPipeline`       | `row-filtered`                | 1 site has `native-classic`                                                                                                                                  | It changes the queries that a plug-in sees. The default gives the recorded rows                                                                                                                                                                                                                                                                                                                                                               | The query that your plug-in receives                                                                                                                                                                                                                                                                                                                                                                            |
| `webApiCollectionUnlink`             | `navigation`                  | 1 site; 1 has `lookup`                                                                                                                                       | Not known yet. With `lookup` an encoded `$id` was taken, and a second removal changed the child's ETag                                                                                                                                                                                                                                                                                                                                        | A `DELETE` of a `$ref` with a percent-encoded `$id`, and a second `DELETE` by the same `$id`                                                                                                                                                                                                                                                                                                                    |
| `webApiFetchXmlTransport`            | off                           | 1 site                                                                                                                                                       | Limits of the address length behind a gateway                                                                                                                                                                                                                                                                                                                                                                                                 | The longest query that works                                                                                                                                                                                                                                                                                                                                                                                    |
| `webApiGlobalPaging`                 | off                           | 1 site has `maxpagesize`; 1 read by a code component ignored it                                                                                              | Perhaps the kind of the request: the code component's host sent the read without pages                                                                                                                                                                                                                                                                                                                                                        | A read of all rows with `Prefer: odata.maxpagesize=2`                                                                                                                                                                                                                                                                                                                                                           |
| `webApiManyToManyParentChain`        | the chain is read             | 1 site has `unexpected-error`; 1 reads the chain                                                                                                             | Not known yet                                                                                                                                                                                                                                                                                                                                                                                                                                 | An OData list of a table whose Parent permission passes a many-to-many relationship                                                                                                                                                                                                                                                                                                                             |
| `webApiSelfNnPermissionErrors`       | off                           | 1 site                                                                                                                                                       | A relationship of a table with itself, and a missing right                                                                                                                                                                                                                                                                                                                                                                                    | The text of the refusal                                                                                                                                                                                                                                                                                                                                                                                         |
| `webApiUpdatePermissionQuery`        | off                           | 1 site                                                                                                                                                       | Not known yet                                                                                                                                                                                                                                                                                                                                                                                                                                 | An update with more permission paths than Dataverse joins                                                                                                                                                                                                                                                                                                                                                       |
| `webFileLastModified`                | `none`                        | 498 answers of 6 sites, Enhanced data model: `none`; 17 files of 2 websites of one organisation, Standard data model: `content`, `modifiedon` of the note    | Whether a web file has a date, and [which requests get a 304](../mirage/docs/http-headers.md#last-modified-and-conditional-requests). A declared standard data model selects `content`. Not proven: that the data model is the reason                                                                                                                                                                                                         | The `Last-Modified` header of a web file                                                                                                                                                                                                                                                                                                                                                                        |
| `webFileMimeCharset`                 | `source`                      | 6 sites, Enhanced data model: `source`; 2 sites, Standard data model: `utf8`                                                                                 | `source`: a web file has the MIME type of its attachment, and a stylesheet has a UTF-8 charset too. `utf8`: every type has it. A declared standard data model selects `utf8`: [when it applies](#what-the-platform-facts-select). Not proven: that the data model is the reason                                                                                                                                                               |

#### Stricter or clearer on purpose

Here Mirage does not copy the recorded site. If your page or test depends on the other answer, it depends on something that a
visitor can misuse or that a test cannot rely on. Correct the page first, and use the setting only to reproduce the hosted
answer.

| Setting                                    | Default                       | Recorded                            | Why, and what the recorded site does                                                                                                                                                                                                                                                                              | Check before you set it                                                                             |
| ------------------------------------------ | ----------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `confirmationLinkReuse`                    | `one-time`                    | 1 site has `reusable`               | Stricter on purpose. A hosted site accepts a confirmation link again                                                                                                                                                                                                                                              | Only to reproduce the second use                                                                    |
| `contactScopeUnboundCreate`                | the recorded create only      | 2 sites; 1 without a sign-in        | A create without a contact is admitted for the [recorded rights](../mirage/docs/dataverse-parity.md#contact-scope-create), with and without a sign-in. Every other case is not recorded and refused, and the finding of the refusal says so                                                                       | A create without a contact with the rights of your permission, then the row in Dataverse            |
| `dataverseChoiceCursor`                    | `value`                       | 1 environment has `label`           | Clearer on purpose. With `label`, a later page skips or repeats rows with equal labels, and which ones depends on random IDs                                                                                                                                                                                      | Only to reproduce the skipped rows                                                                  |
| `dataverseErrorStacks`                     | `diagnostic`                  | 1 environment                       | A captured text needs a pack with the templates                                                                                                                                                                                                                                                                   | Only for a test of the exact text                                                                   |
| `executeWorkflowAccess`                    | `list-action`                 | 2 sites have `any-on-demand`        | Stricter on purpose. On a hosted site the criterion of a workflow action decides only what is shown: a request for a row that never met it ran the workflow. A refused run has the warning `EXECUTE_WORKFLOW_HOSTED_ACCESS`, which names the workflow and the criterion                                           | Only to reproduce the hosted run                                                                    |
| `knowledgeEntitiesContentAccess`           | `filtered`                    | 1 site has `unfiltered`             | Stricter on purpose. The recording is weak                                                                                                                                                                                                                                                                        | `entities.knowledgearticle` for an article of another access level                                  |
| `liquidEscapeOnce`                         | `dotliquid`                   | 1 site has `passthrough`            | Stricter on purpose. The recorded site prints the text without escaping it                                                                                                                                                                                                                                        | Only to reproduce the hosted output                                                                 |
| `liquidHtmlSafeInput`                      | `excluded`                    | 1 site has `observed`               | Stricter on purpose. The recorded site keeps `input` elements in sanitized text                                                                                                                                                                                                                                   | Only to reproduce the hosted output                                                                 |
| `liquidMissingData`                        | `diagnostic`                  | 1 site has `empty`                  | Clearer on purpose. A hosted site prints nothing for a table that it does not have. In Mirage a table is often only missing in the project                                                                                                                                                                        | Only to reproduce the empty output                                                                  |
| `liquidStripHtmlScriptText`                | `remove`                      | 1 site has `preserve`               | Stricter on purpose. The recorded site keeps the text of a script                                                                                                                                                                                                                                                 | Only to reproduce the hosted output                                                                 |
| `modalLoadOrdering`                        | `ready`                       | Local timing only                   | Mirage waits until a dialog has loaded, so that a test does not depend on the speed of the computer                                                                                                                                                                                                               | Only when a script needs the raw order                                                              |
| `portalFetchIdentityOperators`             | the signed-in contact         | 1 site has `application-user`       | Stricter on purpose. The recorded site answers a query for the current user as the user of the site; Mirage refuses it                                                                                                                                                                                            | Only to reproduce that answer                                                                       |
| `privateSiteAdmissionLifetime`             | `application-cookie`          | 1 site has `fixed-day`              | Shorter on purpose. The hosted 24 hours are inferred                                                                                                                                                                                                                                                              | A visit an hour after the admission                                                                 |
| `recordFilterDelaySeconds`                 | `0`                           | 1 site takes minutes                | Faster on purpose. A changed table permission or web role reaches the security roles and record filters in Dataverse with the next request, so a test need not wait                                                                                                                                               | Whether your application copes with the former filters for some minutes                             |
| `registrationDuplicateMessages`            | `generic`                     | 1 site has `named`                  | Stricter on purpose. A hosted site tells a visitor which user names and addresses exist                                                                                                                                                                                                                           | Only to reproduce the hosted text                                                                   |
| `scriptNonceScope`                         | `proven`                      | 2 sites have `every-script`         | Stricter on purpose. A hosted site also gives the nonce to scripts that data writes                                                                                                                                                                                                                               | Only to reproduce the hosted page                                                                   |
| `searchUnpublishedPages`                   | `excluded`                    | 1 site has `listed`                 | Stricter on purpose. A hosted search lists draft pages to everybody                                                                                                                                                                                                                                               | Only to reproduce the hosted results                                                                |
| `tablePermissionOrphans`                   | the recorded rows             | 1 site                              | `closed` is stricter than the site; `unrestricted` also opens cases that nobody recorded                                                                                                                                                                                                                          | Whether a parent permission is inactive                                                             |
| `tablePermissionParentWithoutRelationship` | the permission grants nothing | 1 site has `unfiltered-collections` | Stricter on purpose. A Parent permission without a relationship opens every row in lists on a hosted site                                                                                                                                                                                                         | Whether the export has such a permission: repair it                                                 |
| `webApiErrorStacks`                        | `diagnostic`                  | 1 site                              | A captured text needs a pack with the templates                                                                                                                                                                                                                                                                   | Only for a test of the exact text                                                                   |
| `webApiPagingCursor`                       | the whole request             | 1 site has `keyset`                 | Stricter on purpose. The next link of Mirage belongs to the whole request and to the data, so a test notices a write between two pages. The recorded site goes on after the last row                                                                                                                              | Only to page across writes as the site does                                                         |
| `webApiRequestBody`                        | `strict`                      | 2 sites have `portal-classic`       | Stricter on purpose, and this stays so. A hosted site reads a JSON string that holds an object, and then does not check the column list. Mirage refuses the string, and the warning `WEBAPI_STRING_BODY_REFUSED` names the table and this setting. `portal-classic` reads the string and still checks the columns | Correct the page: call `JSON.stringify` once. Only while you cannot change it, set `portal-classic` |
| `webApiWildcard`                           | `enforced`                    | 2 sites                             | `exempt` shows every column of a table with `*`                                                                                                                                                                                                                                                                   | The columns of such a table in a Web API answer                                                     |
| `webApiWildcardExpiresAt`                  | none                          | Local rule                          | Ends `webApiWildcard: exempt` on a date                                                                                                                                                                                                                                                                           | none                                                                                                |

One such difference has no setting. A masked column shows its mask to the visitor. In Mirage, a query that filters or orders
by such a column answers 400. The recorded site (1 site, 2 runs) answers it with 200 and compares the stored values. So a
visitor can find out the hidden value with a few filters. Do not rely on masking to hide a value from a visitor who can filter
by the column: leave the column out of `Webapi/<table>/fields`. See
[column security](../mirage/docs/dataverse-parity.md#column-security-on-portal-reads).

#### The recorded behaviour is the default: another value still acts

Without the setting Mirage answers as the recorded sites do. Each value still acts: one that differs from the default changes
the answer, so look at your site before you keep or delete it. A value that states the default gets the finding
`OBSERVED_VALUE_REDUNDANT`: delete the line.

| Setting                   | Default                               | Recorded                  | Note                                                                                                       |
| ------------------------- | ------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `dataverseBulkTargetType` | `required`                            | 1 environment             | The recorded environment does this                                                                         |
| `fetchLinkBudgetError`    | `documented`                          | 1 environment, both texts | Only the text of the error differs                                                                         |
| `hostDirectories`         | `host-answers`                        | 3 sites                   | Every recorded site does this                                                                              |
| `legacyJqueryUiScript`    | `empty`                               | 3 sites                   | Every recorded site does this                                                                              |
| `liquidFetchRights`       | the recorded right                    | 2 sites                   | Every recorded site applies the `right` of a query like this. `read-only`, the earlier default, ignores it |
| `liquidFetchXmlLinkTypes` | `portal-classic`                      | 2 sites                   | Every recorded site does this                                                                              |
| `loginPath`               | `/SignIn`                             | 3 sites                   | Mirage reads the sign-in path from the export                                                              |
| `nativeFormTransport`     | `postback`                            | 3 sites                   | Every recorded site does this                                                                              |
| `requestValidation`       | `aspnet-query`                        | 2 sites                   | Every recorded site does this                                                                              |
| `richTextEmptyValue`      | `absent`                              | 3 sites                   | Every recorded site does this                                                                              |
| `richTextReadyEvent`      | `absent`                              | 1 site                    | No recorded page sent the event                                                                            |
| `servicesAbout`           | `status-page`                         | 3 sites                   | Every recorded site does this                                                                              |
| `subgridLabelMarkup`      | `sanitized`                           | 1 site                    | The recorded site does this                                                                                |
| `webApiAntiForgery`       | `decryption-401`                      | 2 sites                   | Every recorded site does this                                                                              |
| `webApiCdsErrorCode`      | `cdscode`                             | 3 sites                   | Every recorded site does this                                                                              |
| `webApiCdsErrorMessage`   | `Common Data Service error occurred.` | 3 sites                   | Every recorded site does this                                                                              |
| `webApiFetchJoinFields`   | `structural`                          | 3 sites                   | Every recorded site does this                                                                              |
| `webApiFetchXmlLinkTypes` | `portal-classic`                      | 2 sites                   | Every recorded site does this                                                                              |
| `webApiInnerError`        | `all-errors`                          | 3 sites                   | The site setting `Webapi/error/innererror` decides whether an answer has the inner error                   |
| `webApiLookupFields`      | `explicit-wire`                       | 1 site                    | The recorded site does this. `logical-aliases` derives the lookup name from the column's logical name      |
| `webApiMemberReads`       | `refused`                             | 1 site                    | The recorded site does this                                                                                |
| `webApiTwoDigitYearMax`   | `2049`                                | 1 site                    | The recorded site does this. Only for dates with a two-digit year                                          |
| `webApiWriteResponse`     | `portal-empty-204`                    | 3 sites                   | Every recorded site does this                                                                              |

#### Settings that were removed

Mirage no longer has these settings, because no recorded site answers in two ways. It always answers as the recorded sites do.
A configuration that still states one is refused, also in a personal file and under `observed.profiles`. The message names
each such line: delete it.

`azureFileResponse`, `dataverseExpandLimit`, `fetchAllWithoutFilter`, `liquidDecimalStringMultiply`, `liquidFetchErrorMessage`, `liquidFetchExecution`, `liquidFetchTop`, `liquidFilterErrors`, `liquidFilterRegistration`, `liquidHtmlVoidSerialization`, `liquidPathAndQueryFragment`, `liquidRelativeQueryResolution`, `liquidServiceTags`, `liquidTimesDispatch`, `modalFormShell`, `modalFormWebsite`, `pageErrorPresentation`, `portalFetchTextInequality`, `portalFetchXmlAuthoring`, `powerPagesFlowTriggerSchema`, `redirect301`, `serverLogicResponse`, `siteMarkerRedirect`, `webApiApply`, `webApiCountSegment`, `webApiDateParsing`, `webApiErrorDetails`, `webApiFetchAllAttributes`, `webApiFetchNameAttributes`, `webApiFieldListCase`, `webApiFileDownload`, `webApiInvalidDate`, `webApiMutationPermissionText`, `webApiNavigationListing`, `webApiReadResponse`, `webApiReferenceErrors`, `webApiWriteHeaders`, `webTemplateResponseNewline`.

### What the values do

| Convention                               | Settings                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in and site visibility              | `loginPath`: the sign-in path when the export omits the login setting; default `/SignIn`, as every recorded site. Both spellings open the page. `siteVisibility: private` shows the private-site banner.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Anonymous data access                    | `anonymousDataAccess: blocked` (default `allowed`): the tenant's "Disable anonymous access" control, which an export does not show; anonymous visitors read no Dataverse data even where a table permission grants Anonymous Users, and can still write.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Generative AI governance                 | `siteUserGenerativeAi: disabled` (default `enabled`): the Copilot hub blocks AI for site users, and the Data Summarization API answers 400 `90041001`; [data packs](../mirage/docs/data-packs.md#portal-data-summarization-fixture).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Microsoft Entra authority                | `azureAdAuthority`: one tenant's authority when the exported AzureAD setting is absent; shared aliases and placeholders are rejected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Portal-created row identity              | `portalApplicationUser`, `portalApplicationUserId`: the application's display name and systemuser GUID.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Portal id                                | `portalId`: the site's hosted portal id (the admin-center id), a GUID. It differs from the website record id and is not in an export; when set, Mirage shows it as `Microsoft.Dynamic365.Portal.id` and on the custom error page, sends it as a cloud flow's `siteId` ([flow API](../mirage/docs/operations.md#power-pages-flow-api)) and writes it as the `scp` claim of [implicit grant tokens](../mirage/docs/sim-administration.md#implicit-grant-tokens). Default: the website id.                                                                                                                                                                                                                                   |
| Search page                              | `searchPage: keyword` or `summary`: what a page whose template rewrites to `~/Pages/Search.aspx` shows. `keyword`: the heading and the site's `Faceted Search` templates, filled by local search, or a result list without those templates. `summary`: the control of search with generative AI, which stays empty locally. Default: `keyword` with the standard data model or with `Search/EnableGenerativeAI` false, else `summary`. [The search page](../mirage/docs/liquid-parity.md#the-search-page).                                                                                                                                                                                                                |
| Unpublished pages in search              | `searchUnpublishedPages: listed` lists web pages in a non-visible publishing state in search results, and admits them as search summary sources, for every visitor, as hosted Dataverse search does. Default `excluded`: only a visitor who may preview unpublished content finds them.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Rollup new-row state                     | `rollupCreateState: not-calculated` (default `calculated`): rollup columns stamp a new row NotCalculated (state 0, `_date` empty or the column's last mass calculation, Count/Sum/Average over a related table 0, other values null), as columns created empty and saved by the classic rollup designer do; the default stamps Calculated with the row's `createdon`, as a column created with its definition through the Web API does. [Rollups](../mirage/docs/dataverse-contract-modules.md#rollup).                                                                                                                                                                                                                   |
| Knowledge articles through entities      | `knowledgeEntitiesContentAccess: unfiltered` makes `entities.knowledgearticle` return every article the table permissions allow while `KnowledgeManagement/ContentAccessLevel/Enabled` is true, as a hosted enhanced data model site does. Default `filtered`: only an article that shares a content access level with the visitor, as `knowledge.articles`; an enhanced site reports `KNOWLEDGE_CONTENT_ACCESS_ENTITIES_UNFILTERED` when an article is hidden.                                                                                                                                                                                                                                                           |
| List OData feeds                         | `listODataFeeds: removed` (default) or `served`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| List workflow execution                  | `executeWorkflowAccess: any-on-demand` runs any on-demand workflow posted to `/_services/execute-workflow` as the site's application user, from any page, as hosted sites do. Default `list-action`: only a list's own workflow action, on a record the visitor can read and write; on a Bootstrap 5 site also the workflow of a list link, subgrid link or basic form button that Mirage draws; a list link also runs for a signed-in contact with Read alone in Global scope. A refused run reports `EXECUTE_WORKFLOW_HOSTED_ACCESS` with the workflow and the criterion that the row does not meet.                                                                                                                    |
| Native form number cultures              | `nativeNumberCultures: locale-data` formats and parses Basic Form and multistep form number boxes of a page language other than en-US and de-DE with that language's marks from the locale data (uncaptured), a space group mark accepting U+0020, U+00A0 and U+202F. Default `captured`: only en-US and de-DE boxes are localized; others keep invariant numbers and report `FORM_NUMBER_CULTURE_UNCAPTURED`.                                                                                                                                                                                                                                                                                                            |
| Local account duplicates                 | `registrationDuplicateMessages: named` answers a registration with a taken user name or address with the hosted `The username "<name>" is already taken.` or `The email "<address>" is already taken.`, which reveal accounts. Default `generic`: 409 naming neither, with the warning `LOCAL_ACCOUNT_DUPLICATE_HOSTED_MESSAGES`.                                                                                                                                                                                                                                                                                                                                                                                         |
| Local account confirmation links         | `confirmationLinkReuse: reusable` lets a confirmation link be used again until the account changes, as hosted sites do. Default `one-time`: a second use answers 403 and then reports the warning `LOCAL_ACCOUNT_CONFIRMATION_HOSTED_REUSE`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Private-site admission lifetime          | `privateSiteAdmissionLifetime: fixed-day` keeps an admission 24 hours whatever the application cookie lifetime (hosted sites kept one at least 59 minutes with a 6-minute cookie; the 24 hours are inferred). Default `application-cookie`: the `ExpireTimeSpan`, 24 hours without it; a shorter one reports `PRIVATE_SITE_ADMISSION_HOSTED_LIFETIME`.                                                                                                                                                                                                                                                                                                                                                                    |
| Enhanced Read grants                     | `observed.enhancedReadGrants` records confirmed or missing Read privileges and invalid filters by web role GUID. See [recorded Read privileges](../mirage/docs/dataverse-parity.md#recorded-read-privileges).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Delayed record filters                   | `recordFilterDelaySeconds`: how many seconds a change of table permissions or web roles takes to reach the security roles and record filters in Dataverse under enhanced authorization, 0 (default) to 86400. Hosted sites take minutes; [enhanced authorization](../mirage/docs/dataverse-parity.md).                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Web API dates                            | `webApiTwoDigitYearMax`: the last year of a two-digit year in a month-first date, default `2049`; [date input contracts](../mirage/docs/dataverse-parity.md#observed-portal-culture-parsed-dates).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Web API errors                           | Mirage answers the stable reader messages of the hosted sites, and the finding keeps the detailed reason. `webApiErrorStacks: response-template` also needs exact trusted pack templates; [data packs](../mirage/docs/data-packs.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Dataverse HTTP reader errors             | `dataverseErrorStacks: response-template` (default `diagnostic`) needs separately registered pack `dataverseErrorTemplates`; [data packs](../mirage/docs/data-packs.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Dataverse bulk target type               | Standard-table Web API bulk requests require `@odata.type` on each target by default (`required`). Use `dataverseBulkTargetType: inferred` for legacy clients that omit the type. See [records and bulk](../mirage/docs/dataverse-api.md#records-and-bulk).                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Dataverse choice cursor                  | `dataverseChoiceCursor: label` uses choice labels for direct HTTP continuation comparisons while sorting by numeric value. This can skip or repeat rows. The default `value` uses numeric comparisons.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Dataverse FetchXML attribute diagnostics | `dataverseAttributeErrorContexts`: entity logical name to `{ organizationIndex, metadataId? }`. An exported `MetadataId` wins over `metadataId`. Only genuine missing-attribute errors use it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Captured metadata epoch                  | `webApiGlobalMetadataVersion`: numeric epoch shared by CSDL ETags and record annotations while source metadata is unchanged; a local metadata change switches to one synthesized epoch, row edits do not.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Portal relationship removal              | A `DELETE` of the `$ref` of a lookup or of a one-to-many link asks `Webapi/<table>/fields` for no name. Set `webApiCollectionUnlink: lookup` only for a site that takes a percent-encoded `$id` and changes the child's ETag on a second removal by `$id`; the child table must be enabled there. Table permissions, POST behavior and many-to-many checks stay unchanged.                                                                                                                                                                                                                                                                                                                                                |
| Code component metadata                  | `webApiEntityDefinitions: answered` answers the code component host's `EntityDefinitions` read (`context.utils.getEntityMetadata`) with the table's metadata, as a hosted site did in November 2026. Default `refused`: every read with the host header answers 403 9004010E and `getEntityMetadata` rejects, as hosted sites have answered since December 2026. Without the header the read answers 404 either way.                                                                                                                                                                                                                                                                                                      |
| Portal write responses                   | `webApiWriteResponse: portal-classic` uses the portal origin and `/api/data/v9.1/` for entity identifiers and omits Content-Type on 204 entity POST/PATCH responses. `portal-empty-204` omits it on every 204 (property PUT/DELETE, entity DELETE, `$ref`, `$value` and file writes too) and is the default. Whatever the value, a 204 create or entity PATCH sends `Location: <origin>/_api/<entity set>(<id>)`.                                                                                                                                                                                                                                                                                                         |
| Portal record JSON                       | Successful record GETs are indented by two spaces with CRLF. A mapping’s `odataPropertyOrder` supplies the CSDL order for selected fields. The primary identifier comes first when no order is supplied. The Web API also routes `/_api` without its slash and an `/_API/` prefix in another case (400 and 500 9004010A), a trailing slash, unbound function calls (404 9004010C), bound operations (400 9004010A), adx_ tables on the enhanced data model (unknown sets), `HEAD` on a path outside tables (406), system query options in another case (400 9004010B) and parameters that a collection or keyed read does not take, also repeated (400 9004010B). A whole money amount is written as a double (`1000.0`). |
| Server logic responses                   | No setting: always the [HTTP and connector responses](../mirage/docs/operations.md#reproduce-a-hosted-server-logic-call) of a hosted site, where `error` is a text. The reason is in a finding.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Server logic timeouts                    | `serverLogicTimeout: { seconds: 120 }` caps the site's deadline. Include `flowPayloadBytes` only for a measured [flow timeout](../mirage/docs/operations.md#reproduce-a-hosted-server-logic-call).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Server logic collection actions          | `serverLogicCollectionActionErrors: [x_Measure]` models the hosted HTTP 500 connector response only for listed collection-bound POST actions. Verify the failure on your site before adding the action name.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Server logic Parent reads                | `serverLogicParentODataError: [x_child]` models a recorded OData failure for named child tables with a direct Parent lookup to a Contact-scoped table. FetchXML remains available. Omit this option if reads succeed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Portal read cache                        | `webApiReadCache: { seconds }` (195 to 414) turns the cache on. It is off by default: every read answers the current rows. With the setting, repeated identical successful portal Web API reads of one visitor are answered from a cache, provider-backed ones included, as on a hosted site; [provider-backed tables](../mirage/docs/dataverse-parity.md#provider-backed-tables-on-the-portal-web-api). `externalUpdates: stale` also keeps keyed reads old after a direct update.                                                                                                                                                                                                                                       |
| Portal member reads                      | `webApiMemberReads: served` keeps `/<column>` and navigations to another table readable. Default `refused` (403 All Columns, as hosted sites answer).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Web API request bodies                   | `webApiRequestBody: portal-classic`: single-layer decoding of a JSON object string. Default `strict` rejects primitive roots, and `WEBAPI_STRING_BODY_REFUSED` names a string that holds an object. Table, row, field and private-property guards always apply; the native forbidden-field transport bypass is not emulated.                                                                                                                                                                                                                                                                                                                                                                                              |
| Page address validation                  | `requestValidation: diagnostic`: renders pages whose address a hosted site refuses. By default (`aspnet-query`) a GET or HEAD page request with markup in a query value or path answers 500, and so does a portal Web API request with such a path. See [refused page addresses](../mirage/docs/liquid-parity.md#refused-page-addresses).                                                                                                                                                                                                                                                                                                                                                                                 |
| Page error presentation                  | A 500 server exception of a GET page request shows the generic error page, with the DevTools server log, as on every recorded site. The finding has the reason, and the response header `x-sim-error-code` names its code. `customErrors: disabled` names the exception in its `RTGE01` entry; default `enabled`.                                                                                                                                                                                                                                                                                                                                                                                                         |
| Form submission errors                   | `formSubmissionErrorMarkup: paragraph` for a plain `<p>`, or `inline` for plain text. Without the setting, a page shows the recorded danger paragraph with a warning icon, and a create dialog shows a missing right in the validation summary. A refused lookup always shows in the summary. Message text stays escaped in JSON and postback errors.                                                                                                                                                                                                                                                                                                                                                                     |
| HTTP transport and policies              | `strictTransportSecurity`: the HSTS header the site sends, sent on http loopback only. `defaultContentSecurityPolicy: platform`: the default policy of sites created after November 10, 2025, as hosted sites send it. `scriptNonceScope: every-script`: every script and inline handler gets the nonce or its hash, data-written ones included, as hosted sites do (the default `proven` withholds them); `corsPages` (with `siteVisibility: public`): authored pages shared across origins from an exact allowed origin; [HTTP transport and CORS](../mirage/docs/http-headers.md), [Content Security Policy](../mirage/docs/content-security-policy.md).                                                               |
| Edge controls                            | `ipRestrictions`: the site's IP allow list (addresses and CIDR ranges, or `{ allowed, withheld }` from `readPowerPagesEdge`); a visitor address outside it gets the hosted 403 page, and with withheld rows a visitor not on the known entries is refused. `firewall`: `{ mode, customRules }`, the WAF policy mode and custom rules as `readPowerPagesEdge` reports them, evaluated before the site; a rule that cannot be decided locally fails closed. The managed rule set is not emulated; [edge controls](../mirage/docs/http-headers.md#edge-controls).                                                                                                                                                            |
| Power BI                                 | `powerBiOutput: empty`: a site whose `{% powerbi %}` output was captured empty (integration off); [service fixtures](../mirage/docs/service-fixtures.md#power-bi-in-liquid).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Exported SDK facts                       | `sdkMessages`: exported message GUID to `{ name }`; `pluginSources`: C# type name to `{ path, root? }`; a relative `root` resolves against the project file's folder, in catalogue settings against `sourceRoot` (the default root).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

## State and several sites

`portals: all` makes every configured target available in one browser; origins activate on visit and `--site` selects
the first. It cannot be combined with `--url`, `--source`, `PAQVILO_URL` or `PAQVILO_SOURCE`, two targets may not share
an origin, and `caution` environments are left out unless selected or `includeCaution: true`. `--portals selected`
limits lifecycle operations to one site.

Each Mirage site has its own port, state file and session cookie; use distinct fixed ports or `0`. A linked project
file's `port` counts for its site. Port, state, preset
and Solution CLI overrides apply to the selected site.

`mirage preflight`, `inspect`, `corrections`, `bootstrap-report` and `plugins` with `--site` read the linked project as a
start does: at the portal whose source is that of the site (`inspect` reports every portal without `--portal`), with the
settings of the site before those of the project. An
option that names or shapes one source (`--source`, `--solution-root`, `--solution-order`, `--data-model`,
`--authorization-model`, `--bootstrap-version`) or a named source profile leaves the project out.

Runtime discovery, logs and generated projects live under `.paqvilo/` beside the catalogue; a standalone `--project`
uses its own directory, and `mirage serve`, `render`, `capture-stylesheets` and `capture-snippet-composition` accept
`--state-dir`. For a background runtime, run the stop command `mirage start` prints; which runtimes `mirage status` and
`mirage stop` select is described in [Mirage in the Lense browser](../mirage/docs/toolkit-integration.md).

Visitors of one runtime have independent cookies but share configuration and records. Independent scenarios need
separate state files or persona contexts; see [concurrent testing](public-api.md#test-many-visitors-concurrently) and
[state storage](../mirage/docs/state-storage.md).

## Standalone Mirage projects

A version 2 Mirage project file contains `defaultPortal`, `portals`, `solutions`, `references` and `dataPacks`, plus the
project-scope settings above. Portals are
`{ id, path, origin?, solutions?, reference?, deploymentProfile?, observed?, dataModel?, authorizationModel?, bootstrapVersion? }`, Solutions `{ id, path }`,
references `{ id, origin, default? }`. Paths are project-relative and each portal has its own state. References select
context; they authorize no network reads or writes. Solutions layer in dependency order, and
independent Solutions in the listed order, unless `solutionOrder: explicit`.

`stateDirectory` moves the saved state of a project from `.paqvilo/` to `<stateDirectory>/<portal>/state.json`; API and
model-driven projects use `organization` as `<portal>`. With `simulation.level: dry-run` no state file is read or
written, so `stateDirectory` and `--state` name no file. `mirage stop` beside the same `--project` or `--site` still
takes `--state`, with the `stateKey` that the runtime reports. See [simulation levels](../mirage/docs/simulation-levels.md).

An API or model-driven project can inherit a catalogue site's Mirage settings. For example, save this as
`mirage.dataverse.project.yml` and run `paqvilo mirage start --project mirage.dataverse.project.yml`.

```yaml
version: 2
extends: ./paqvilo.config.yml
site: sample
runtime: { kind: dataverse-api }
```

Point `extends` at a trusted catalogue relative to the project file. Its former other name, `catalogue`, is refused: rename
it to `extends`.
Omitting `site` follows `PAQVILO_SITE`, then `defaultSite`, then the first site. Mirage reads the catalogue's
`paqvilo.config.local.yml` and environment settings. Its `solutionRoots` supply `solutions` under the selected checkout
(`PAQVILO_REPO` overrides `sourceRoot`). Inherited settings such as `dataPacks`, `pluginAssemblyBuilds`,
`pluginSandboxAssemblies` and `deploymentProfiles` keep their catalogue path bases. Inherited `platform` and
`uploadedAssemblies` apply too, and so do `acceptedFindings` and `corrections`
([what `--project` inherits](static-analysis.md)). Project keys replace entire inherited settings, so `dataPacks: []`
clears the inherited list, and `corrections: null` or `acceptedFindings: null` leaves the inherited files out. Paths
written in the project remain project-relative. The site's own `mirage.project` link is ignored.

The startup preset comes from `--preset`, else the project, else the catalogue site, and applies when the runtime is
served (`mirage serve`, `mirage dev`); other commands apply a preset only when `--preset` is passed. `mirage dev` and
`mirage start` with `--project` take catalogue-only site settings such as `personaContexts` from the site `--site`
selects, else from the site whose `mirage.project` is that file; `--config` alone selects no site
([persona contexts](../mirage/docs/persona-catalog.md#isolated-contexts-and-scenarios)).

### Port, state file and browser

A project file can say where and how it runs, so `mirage start`, `dev` and `serve` need no options for it:

```yaml
version: 2
runtime: { kind: dataverse-api }
solutions:
  - path: ./solutions/Core
port: 8791
stateFile: .paqvilo/api/state.json
browser:
  profile: api
```

- `port` wins over the `mirage.port` of the catalogue site that links the project; `--port` wins over both. The port of
  a site that the project inherits from (`extends`) applies only when none of these is set.
  `mirage status` and `stop` find the runtime by its record, so they need no port.
- `stateFile` wins over `stateDirectory`; `--state` wins over both. Give the file a folder of its own under `.paqvilo/`:
  its folder also holds file bytes, caches and local keys. Two projects whose `stateFile` lies in one folder cannot run
  at the same time (409 `StateFolderInUse`), and `paqvilo init --check` reports a state folder that Git does not ignore.
- `browser` takes the keys of the catalogue's [`browser`](#lense-catalogue-settings) mapping. The keys it gives replace
  the catalogue's, and options such as `--profile`, shell variables and `.env` win over them. `profile`, `userDataDir`
  and `cdpUrl` replace each other: one named in the project drops the other two of the catalogue, and an option or
  variable that names one drops the other two of the project. It applies to the browser that `mirage dev` opens;
  `mirage start` opens none and does not read it.

A version 1 project file ignores these three settings and reports `PROJECT_CONFIG_KEY_UNKNOWN`.

### Personal project settings

Put your own values in a file named after the project file, such as `api.local.yml` for `api.yml` (`.local.yaml` and
`.local.json` work too). It has the same format, needs no `version`, and lies over the project file by the rules of
`paqvilo.config.local.yml`: mappings merge, while a list, a value or `null` replaces the shared one. The files of
[`corrections`](../mirage/docs/corrections.md#where-to-name-the-files) add up instead.

```yaml
# api.local.yml
port: 8795
browser:
  profile: api-second-checkout
```

Relative paths resolve from the same folder as those of the project file. The project file must be valid on its own,
unknown keys of either file are refused, and only one local file may exist. Every command and Setup read it with the
project file; `mirage inspect` reports it as `localFile`. A version 1 project file takes no local file and reports
`PROJECT_LOCAL_FILE_IGNORED`. Keep the file out of Git: new projects ignore `*.local.yml`, a save in Setup adds the rule
for its project file, and `paqvilo init --check` reports a local file that Git does not ignore. `mirage status` and
`mirage stop` still find the runtime of a project whose files have a mistake.

Use the catalogue for ordinary project development; the standalone form suits embedded tools and repeatable runtime
inputs. A test starts a project file with
[`createSimulator({ projectFile })`](public-api.md#start-a-configured-site-or-project). See [bootstrap and sources](../mirage/docs/bootstrap-and-sources.md).
