# Command-line usage

Run `npx --no-install paqvilo --help`, then append `--help` to any command for its own options: every Lense command,
every Mirage command and lifecycle action, every public Mirage tool and every `paqvilo dataverse <command>`
(`paqvilo lense resources --help`, `paqvilo mirage serve --help`, `paqvilo dataverse plan --help`);
`paqvilo lense --help` lists every Lense and catalogue Mirage lifecycle option. Help needs no configuration, nor does
`--version` (`paqvilo`, `paqvilo lense` and `paqvilo mirage` accept it). `paqvilo`, `paqvilo lense`, `paqvilo mirage`
and `paqvilo dataverse` without a command print help and exit 0. Unknown commands and options fail as
[argument errors](#argument-errors) describe, also beside `--help`. Public Mirage tool help
(`paqvilo mirage liquid-conformance --help`) checks any arguments beside it against the tool's options without running
it.

In a project, use `npx --no-install paqvilo`. In a toolkit checkout, use `node bin/paqvilo.mjs`.
When parsing JSON, call the CLI directly because `npm run` adds a preamble to stdout.

To check syntax without starting a session, request help for the exact action. For example,
`paqvilo lense agent events --help` lists the event options and `paqvilo mirage data scaffold --help` those of that
action; without the action the help covers every action of the command. Tool help also gives the defaults and the exit
status. Every help accepts `--json`, also of a command that is interactive or prints text only. For example,
`paqvilo lense dev --help --json` returns `{ schemaVersion, command: "help", ok, usage }`. It does not start a browser.
`--version` (or `-v`) after `paqvilo`, `paqvilo lense`, `paqvilo mirage` or `paqvilo dataverse` prints the toolkit
version.
Help checks option names and actions. A successful help request does not validate paths, credentials
or the values required to run the command.

## Command groups

| Command                                         | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Guide                                                      |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| `paqvilo lense <command>`                       | `dev`, `list`, `use`, `map`, `status`, `verify`, `doctor`, `analyze`, `audit`, `resources`, `agent`, `model-driven inspect\|dev`                                                                                                                                                                                                                                                                                                                                                                                                                       | [Lense](lense.md), [model-driven](model-driven-actions.md) |
| `paqvilo mirage demo`                           | Copy the populated sample and open it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | [Demo](demo.md)                                            |
| `paqvilo mirage init\|dev\|start\|status\|stop` | Catalogue-driven Mirage lifecycle; runs through the Lense CLI and shares its catalogue and browser options                                                                                                                                                                                                                                                                                                                                                                                                                                             | [Mirage](../mirage/README.md)                              |
| `paqvilo mirage whoami`                         | Which Mirage serves a loopback address (`--url`, else the site's Mirage port or `--env`): version, instance and name, site, sources' Git branch, container, and what it runs (profile, persona, plug-in mode, companions, state file); exits 1 when no Mirage answered                                                                                                                                                                                                                                                                                 | [Runtime identity](../mirage/docs/runtime-identity.md)     |
| `paqvilo mirage <command>`                      | `serve`, `inspect`, `render`, `data generate\|scaffold`, `preflight`, `capture-stylesheets`, `capture-snippet-composition`                                                                                                                                                                                                                                                                                                                                                                                                                             | [Mirage](../mirage/README.md)                              |
| `paqvilo mirage <tool>`                         | Tools: `bootstrap-report`, `render-sweep`, `liquid-inventory`, `webapi-inventory`, `portal-matrix`, `parity-suite`, `baseline-suite`, `liquid-conformance`, `acceptance`, `enrich-reference`, `reference-parity`, `query-inventory`, `verify`, `verify-storage`, `capture-shell`, `capture-web-files`, `compare-profiles`, `capture-configuration`, `compare-hosted`, `capture-data`, `compare-data`, `corrections`, `app-inventory`, `reset`, `plugins`, `dotnet-builds`, `local-resources`, `trace`, `functions-host`, `operations`, `scene`, `time` | [Mirage reference](../mirage/docs/README.md)               |
| `paqvilo init [dir]`                            | Generate an empty consumer project; `--check`, `--ready`, `--refresh-editor` maintain it                                                                                                                                                                                                                                                                                                                                                                                                                                                               | [Project scaffold](project-scaffold.md)                    |
| `paqvilo setup`                                 | Serve the local `/_setup/` workspace (`lense setup` and `mirage setup` are aliases)                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | [Setup](setup.md)                                          |
| `paqvilo doctor --setup`                        | Check installed dependencies, Node and Git, and that the browser named by `--browser`, `--config` or `./paqvilo.config.yml` is installed; with none of these, or with an unreadable `./paqvilo.config.yml`, it reports the browser as not checked and why. An explicit `--config` that cannot be read fails. `doctor` without `--setup` fails                                                                                                                                                                                                          | [Getting started](getting-started.md)                      |
| `paqvilo analyze`                               | Offline source review (same as `lense analyze`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | [Static analysis](static-analysis.md)                      |
| `paqvilo dataverse <command>`                   | Register a provisioning app, plan/apply/publish metadata and data, export Solutions                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | [Dataverse provisioning](dataverse-provisioning.md)        |

## Paths and quoting

Quote each path or value containing spaces or shell punctuation. Paths keep Unicode, including Cyrillic. Package, site
and pack identifiers have their own validation, so a Unicode or spaced project directory needs an explicit `--name`.

PowerShell:

```powershell
npx --no-install paqvilo init 'C:\Users\example\OneDrive - Example\Проєкт' --name portal-project
npx --no-install paqvilo lense resources --config 'C:\Projects\My Portal\paqvilo.config.yml' --search 'Header & Footer' --json
npx --no-install paqvilo lense list --config 'C:\Projects\My Portal\paqvilo.config.yml' --repo 'D:\Exports\Портал' --json
```

POSIX shell:

```sh
npx --no-install paqvilo init './Мій проєкт' --name portal-project
npx --no-install paqvilo lense resources --config './My Portal/paqvilo.config.yml' --search 'Header & Footer' --json
npx --no-install paqvilo lense list --config './My Portal/paqvilo.config.yml' --repo '/home/example/Exports/Портал' --json
```

In PowerShell, single quotes preserve `$`, `&` and spaces; double an embedded apostrophe (`'C:\Projects\O''Brien'`). In
a POSIX shell, write an embedded apostrophe as `'./O'"'"'Brien'`. Command Prompt uses double quotes and has its own
expansion rules.

You can paste a command that Paqvilo prints into any of these shells. When a path has a character that the shells read
differently, such as `$`, `%` or `!` on Windows, the printed command starts with `node -e` and carries the path encoded.

In Git Bash on Windows, set `MSYS_NO_PATHCONV=1` for commands that take a URL path. Otherwise the shell can
turn a path such as `/` into a Windows filesystem path.

```sh
MSYS_NO_PATHCONV=1 npx --no-install paqvilo lense resources --site portal --page / --json
```

- String options accept `--option=value`, which is how to pass a value beginning with `-` (`--search=--help`).
- `--` ends options: later arguments are positional, never help or JSON flags
  (`paqvilo init --name portal-project -- ./-portal`).
- Repeatable options collect all values (`--solution-root A --solution-root B`). Every other option is given once: a
  repeat is refused with `--X may be given only once` ([argument errors](#argument-errors)).
- An npm script that starts a Mirage (`mirage start`, `dev` or `serve`) can hold defaults. An option after `--` replaces
  the same option of the script. For example, with `"start": "paqvilo mirage start --preset base"`,
  `npm run start -- --preset alt` selects `alt`. This applies to one value after `--` and to a script that gives the
  option once. When a second script already passes the option on, as `mirage:dev:debug` does with `--debug-port`, call
  the first script instead: `npm run mirage:dev -- --debug-port 9333`. The refusal names that command.
- Relative `--config` paths resolve from the current directory (for `init [dir]`, from that project directory); export
  roots follow the catalogue rules ([configuration](configuration.md)). `--repo` or `PAQVILO_REPO` selects the portal
  checkout.
- `~`, `%USERPROFILE%` and `$HOME` expand only if your shell expands them.
- OneDrive folders work as ordinary paths. The CLI does not download online-only placeholders; make files available
  locally. Missing paths, a file where a directory is required and permission failures fail the command.

## Output and exit status

Human reports and help go to stdout; errors go to stderr. With `--json`, results and errors are JSON on stdout; progress
from long-running commands can still appear on stderr, so capture the streams separately. Check `$LASTEXITCODE`
(PowerShell) or `$?` (POSIX) immediately: a parseable report alone is not success.

```sh
npx --no-install paqvilo lense resources --config './My Portal/paqvilo.config.yml' --limit 100 --offset 0 --json > resources.json 2> resources-errors.log
npx --no-install paqvilo mirage preflight --project './My Portal/mirage.project.yml' --json > preflight.json 2> preflight-errors.log
```

The output is UTF-8. PowerShell reads what `npx` prints in the console's code page, also for `>`, which garbles letters
outside ASCII in paths and names. In Windows PowerShell 5.1 `>` also writes UTF-16, which JSON readers refuse. This form
works in both versions, also in a folder on a network share:

```powershell
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$report = npx --no-install paqvilo lense list --json
[IO.File]::WriteAllLines("$($PWD.ProviderPath)/sites.json", $report)
```

Every JSON document has the same two fields, followed by those of the command:

| Document | Fields                                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------------------- |
| Result   | `schemaVersion` (1), `ok`, then the command's own report. `ok` is `true` exactly when the exit status is 0 |
| Failure  | `schemaVersion`, `ok: false`, `error: { code, message }`, with `error.suggestion` when a name was mistyped |
| Help     | `schemaVersion`, `command: "help"`, `ok: true`, `usage`                                                    |

A result with `ok: false` and no `error` is a complete report whose findings fail the command, such as a blocking
`preflight` or a strict inventory. Lense and Mirage lifecycle commands add `command`, `offline`, `writesFiles` and
`errors` ([JSON envelope](lense.md#json-envelope)); `mirage inspect` prints the same fields. `mirage render-sweep --ci`
prints one line per persona, `mirage baseline-suite` one line per scenario before its result and `mirage trace export`
the exported traces, all without these fields. A failed
`node scripts/ensure-dependencies.mjs --check --json` has its message as text in `error`.

`mirage bootstrap-report` and `lense doctor` each print the same report on every run over the same sources. With
`--timings` they also report when they ran and how long they took: `generatedAt` and `summary.timings`
([its phases](../mirage/docs/bootstrap-and-sources.md#bootstrap-report)), or `elapsedMs` per site.

A reader may close the output early (`paqvilo mirage preflight --json | head`). The command then ends without an error
message and keeps its own exit status. `mirage serve` and other commands that run until you stop them shut down, as after
Ctrl+C, the next time they print something.

| Commands                                                                                            | Output and exit status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init`, `setup`, `doctor --setup`                                                                   | `--json` supported; failure 1. `init --check` and `--ready` return 1 for unfinished projects.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Lense `list`, `map`, `status`, `doctor`, `audit`, `resources`, `verify`, `analyze`                  | `--json` supported; invocation, configuration and failed checks return 1, as do strict `audit`/`verify` failures and an interrupted `verify`.                                                                                                                                                                                                                                                                                                                                                                                                               |
| `analyze`                                                                                           | Fails at `--fail-on` (default `error`) or on incomplete inspection; text reports head with READY, INCOMPLETE or ERROR. Doctor's default threshold is `none`. Both also fail on each finding of a rule that `--fail-on-rule` or `analysis.failOnRules` names ([findings and gates](static-analysis.md#findings-and-gates)). Findings in [code that nothing uses](static-analysis.md#code-that-nothing-uses) count only with `--fail-on-unreachable`, and findings that a [correction](static-analysis.md#web-api-field-lists) resolves locally do not count. |
| Lense `agent`                                                                                       | Always JSON, including errors; failure 1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Lense `use`                                                                                         | Human report; writes the chosen site/environment to the catalogue folder's `.env`; without a catalogue it writes nothing; failure 1.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Lense `dev`, `model-driven dev`; Mirage `demo`, `dev`                                               | Interactive sessions. For structured output use `lense agent` with a running session or `mirage start --json` for a local runtime.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Mirage `init`, `start`, `status`, `whoami`, `stop`                                                  | `--json` supported. Failure 1. `start` returns once the runtime is ready and prints its stop command.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Mirage `stop`                                                                                       | Also 2 when a selected runtime could not be verified and may still be running (`unverified`), or still runs after `--timeout` (`remaining` with `timedOut`), also in a stop of all portals (`errors` in the report, `ok: false`).                                                                                                                                                                                                                                                                                                                           |
| Mirage `inspect`                                                                                    | JSON report, with or without `--json`, the same as `lense mirage inspect`; failure 1, also when `--fail-on` finds a finding of its severity (default `none`). `flowReadiness` and `draftFlowReadiness` list [what each exported flow needs](../mirage/docs/operations.md#what-an-exported-flow-needs).                                                                                                                                                                                                                                                      |
| Mirage `preflight`                                                                                  | `--json` supported; 0 nothing blocking in scope, 1 blocking requirements or, with `--fail-on`, a finding of its severity, or with `--fail-on-rule`, a finding with one of its codes (`--strict` counts requirements only), 2 invalid invocation or configuration.                                                                                                                                                                                                                                                                                           |
| Mirage `data`                                                                                       | JSON report; failure 1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Mirage `serve`                                                                                      | JSON readiness report; `--json` also makes errors JSON. Progress on stderr. Failure 1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Mirage `render-sweep`, `portal-matrix`, `liquid-inventory`                                          | `--json` supported; strict findings 1, invocation/runtime errors 2. `render-sweep` also exits 1 for an unmet `--cases` expectation or an `--expectations` difference. With `--strict`, `render-sweep` and `portal-matrix` exit 2 when a page sweep selected no page. `portal-matrix` lists the Liquid errors of pages and does not fail on them; `render-sweep --strict` does.                                                                                                                                                                              |
| Mirage `liquid-conformance`                                                                         | `--json` or `--markdown` (giving both is a usage error, exit 2); `--out FILE` writes the report and leaves stdout empty; invocation/runtime errors 2.                                                                                                                                                                                                                                                                                                                                                                                                       |
| Mirage `bootstrap-report`, `webapi-inventory`, `query-inventory`, `capture-shell`, `verify-storage` | `--json` supported; failure 1. `capture-shell --strict` also fails on unresolved captures.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Mirage `trace`                                                                                      | `--json` prints `{ schemaVersion, ok, command, result }` (`watch`: one per line); a refused filter or setting exits 2, other failures 1. See [request tracing](../mirage/docs/tracing.md#cli).                                                                                                                                                                                                                                                                                                                                                              |
| Mirage `functions-host`                                                                             | Runs until stopped; prints its address and functions. Errors on stderr, failure 1, also when the worker ends by itself. See [Azure Functions](../mirage/docs/azure-functions.md).                                                                                                                                                                                                                                                                                                                                                                           |
| Mirage `operations`                                                                                 | `--json` prints `{ schemaVersion, ok, command, origin, ... }`; failure 1. See [operations](../mirage/docs/operations.md#from-the-command-line).                                                                                                                                                                                                                                                                                                                                                                                                             |
| Mirage `plugins`                                                                                    | `--json` prints `{ schemaVersion, ok, command, builds, assemblies, ... }`; 1 when an assembly failed, for `check` also when one is stale. See [build the assemblies](../mirage/docs/dataverse-plugins.md#build-the-assemblies).                                                                                                                                                                                                                                                                                                                             |
| Mirage `dotnet-builds`                                                                              | `--json` prints `{ schemaVersion, ok, command, builds, diagnostics }`; 1 when a build failed, for `check` also when one is missing or out of date. See [builds of companion services](../mirage/docs/companion-builds.md).                                                                                                                                                                                                                                                                                                                                  |
| Mirage `capture-web-files`                                                                          | `--json` supported; 1 when a file could not be captured. See [web files without content](../mirage/docs/platform-resources.md#web-files-without-content). `--list` marks files of 0 bytes as empty and names the correction that supplies a file; with `--refresh` such a file is `unchanged` or `differs`, which both exit 0.                                                                                                                                                                                                                              |
| Mirage `compare-profiles`                                                                           | `--json` supported; 1 when a profile names a record that the export lacks or cannot be loaded, 0 for differences alone. `--suggest A=B` prints a corrections file. See [compare the profiles](../mirage/docs/deployment-profiles.md#compare-the-profiles).                                                                                                                                                                                                                                                                                                  |
| Mirage `capture-configuration`                                                                      | `--json` supported; `GET` requests only; 1 for a caution environment or a missing sign-in. See [compare with the hosted site](../mirage/docs/hosted-comparison.md#capture-the-hosted-values).                                                                                                                                                                                                                                                                                                                                                               |
| Mirage `compare-hosted`                                                                             | `--json` supported; 0 with differences, 1 for a stale capture, for nothing compared and for what `--fail-on` or `--fail-on-rule` names. See [read the comparison](../mirage/docs/hosted-comparison.md#read-the-comparison).                                                                                                                                                                                                                                                                                                                                 |
| Mirage `capture-data`                                                                               | `--json` supported; `GET` requests only; 1 for a caution environment, a missing sign-in, a refused column, or a table above its `limit`, which is left out (`tooLarge`). See [rows from the hosted site](../mirage/docs/hosted-data.md).                                                                                                                                                                                                                                                                                                                    |
| Mirage `compare-data`                                                                               | `--json` supported; 0 with differences, 1 for a missing or stale capture and for what `--fail-on` or `--fail-on-rule` names. See [rows from the hosted site](../mirage/docs/hosted-data.md#what-compare-data-does).                                                                                                                                                                                                                                                                                                                                         |
| Mirage `corrections`                                                                                | `--json` supported; `--check` exits 1 when a correction is no longer needed, `--report FILE` writes Markdown or JSON. See [corrections](../mirage/docs/corrections.md#the-command).                                                                                                                                                                                                                                                                                                                                                                         |
| Mirage `app-inventory`                                                                              | `--json` supported; 1 when a source cannot be read, with `--strict` also when an app has a part that is not supported locally. See [inventory of the apps](../mirage/docs/model-driven-apps.md#inventory-of-the-apps).                                                                                                                                                                                                                                                                                                                                      |
| Mirage `reset`                                                                                      | `--json` supported; 0 also when there is nothing to reset, 1 when a runtime holds the state and cannot be reset. `--dry-run` changes nothing. See [reset a state](../mirage/docs/state-storage.md#reset-a-state).                                                                                                                                                                                                                                                                                                                                           |
| Mirage `local-resources`                                                                            | `--json` prints `{ schemaVersion, ok, command, origin, folder, recording, resources }`; 1 when a download failed. `fetch --missing` downloads each configured file that is not there. See [blocked resources](../mirage/docs/platform-resources.md#find-and-download-blocked-resources).                                                                                                                                                                                                                                                                    |
| Mirage `scene`                                                                                      | `list` and `status` show all scenes. `start ID`, `status ID` and `stop ID [--run-id RUN_ID]` select one. Without `--run-id`, stop looks up the current run first. `--json` prints `{ schemaVersion, ok, command, origin, ... }` with `scenes` for all or `scene` for one. Failures exit 1.                                                                                                                                                                                                                                                                  |
| Mirage `time`                                                                                       | `--json` prints `{ schemaVersion, ok, command, origin, status, change? }`, for a [tenant](../mirage/docs/time.md#several-organizations) `{ tenant, authority, sites, stopped, differ }`; failure 1.                                                                                                                                                                                                                                                                                                                                                         |
| Dataverse commands                                                                                  | Success reports are JSON. `--json` also sends failures to stdout, otherwise text on stderr. Failure 1; failed data comparisons/queries or non-ready alternate keys 2.                                                                                                                                                                                                                                                                                                                                                                                       |

### The ready line

`paqvilo lense dev`, `paqvilo lense model-driven dev` and `paqvilo mirage dev` print one line for editors and scripts, on
a line of its own on stdout, once they serve and the first page has loaded:

```text
PAQVILO READY lense https://sample-dev.example.com
PAQVILO READY mirage http://127.0.0.1:8787
```

The format is `PAQVILO READY <tool> <origin>`: `lense` or `mirage`, then the origin of the opened page, without path or
query. The regular expression `^PAQVILO READY (lense|mirage) (https?://\S+)$` matches it. The line keeps this form; every
other line of these commands is prose and may change. A start that fails or is closed earlier does not print it. The
VS Code tasks that `init` and `init --refresh-editor` write use it as `endsPattern` of their problem matcher, and
[`init --check`](project-scaffold.md#completion-checks) reports a task whose `endsPattern` cannot match it. For a
runtime in the background use `paqvilo mirage start --json`, which returns when the runtime is ready.

### Findings

`analyze`, `lense doctor`, `lense audit`, `mirage bootstrap-report`, `mirage preflight` and `mirage liquid-inventory`
list their findings in one order: errors, then warnings, then hints, and within a severity by file and position. The
finding lists of the JSON reports have the same order. `lense list` prints its sites as before; its problems are
findings in `--summary` only.

- `--summary` (these commands and `lense list`) prints the verdict, the number of findings per severity and per code,
  and the first errors. With `--json` each site or report has a `findingSummary`:
  `{ total, counts: { error, warning, hint }, codes, errors, omittedErrors }`. `counts` and `codes` cover every finding.
  `omittedErrors` is the number of errors that are not listed. The long lists (findings, resources, tables,
  requirements, resolved settings) are left out.
- A summary stays below 50 KB, also with `--all`. It lists at most 25 errors for all sites together, one per site in
  turn, with texts of at most 240 characters. When not every site fits, those with errors go first. `totals` of
  `analyze`, `lense doctor` and `lense audit` covers the whole report:
  `{ sites, omittedSites, findings, counts, omittedFindings }`, and the text ends with the same numbers. `lense list`
  has `omittedSites`. Use `--site` for the rest.
- `--min-severity error|warning|hint` (`analyze`, `lense doctor`) leaves out the findings below that severity. The text
  says how many. The JSON names it in `minSeverity`, and `analysis.counts` still counts every finding. It cannot be
  combined with `--summary`.
- `mirage.acceptedFindings` names files that [accept known findings](../mirage/docs/accepted-findings.md), each with a
  reason. `analyze`, `lense doctor`, `mirage inspect` and `mirage preflight` show them as accepted, and they do not fail
  the command. An entry that matches nothing any more fails a strict run.
- `lense doctor --strict` also exits 1 for a source checkout on another branch, for a deployment profile that is not compared (with `--mirage`) and for a stale accepted finding. Other warnings do not change the exit code.
- `lense doctor --settings` lists the Mirage settings of each site: the value in force, the source that controls it with
  its place in the file, and what applies when that declaration is removed, or why a start refuses the configuration then. `--deployment-profile <id>` reports another
  configured profile than the one a start uses: its settings, observed values, platform facts and the findings about them.
  The checks that fail a run judge that profile as well: its expected branches, its files and the source analysis. The other
  checks are about a start or every profile. With `--json` the list is `mirage.settings`.
- Neither `--summary` nor `--min-severity` changes the exit status. A report written with `--output` or `--out` is always complete.
- `doctor` breaks long lines at spaces: at the width of the terminal, or at 200 characters when the output is redirected.

```sh
npx --no-install paqvilo analyze --all --summary --json
npx --no-install paqvilo lense doctor --all --mirage --min-severity error
```

### Argument errors

An unknown command or subcommand is one stderr line naming it and the valid choices, exit 1, also with `--help`
(`paqvilo`, `lense`, `lense model-driven`, `lense mirage`, `mirage`, `mirage data`, `mirage trace`,
`mirage operations`, `mirage plugins`, `mirage dotnet-builds`, `mirage local-resources`, `mirage scene`, `mirage baseline-suite`, `dataverse`):

```text
paqvilo: Unknown command "bogus". Choose lense, mirage, dataverse, analyze, init, setup or doctor. Run paqvilo --help for options.
```

A mistyped command, action or option also names the closest one the command accepts, at most two edits away:
`Closest command: list.`, `Closest action: start.` or `Closest option: --config.`. In JSON the same name is
`error.suggestion`.

With `--json`, an unknown command of `paqvilo`, `lense`, `mirage` or `dataverse` has the code `unknown_command`. An
unknown action of a command is an argument error with its family's code from the table below: `lense model-driven bogus`
is `invalid_argument`, `mirage data bogus` is `MIRAGE_FAILED` and `mirage trace bogus` is `InvalidArguments`.
`lense agent` answers an unknown action in JSON on stdout, like its other errors (`invalid_argument`, exit 1).

An unknown option fails in one line, also beside `--help`:
`paqvilo: Unknown option '--bogus'. Run with --help to see supported options.` (the prefix can name the command, such as
`paqvilo init:` or `paqvilo dataverse:`; `mirage inspect`, other direct Mirage commands and public tools print no
prefix). An option of
another action fails the same way (`--limit is not supported by list`), and so does an option without its value
(`Option '--config <value>' argument missing. Run with --help to see supported options.`). The exit code is the
command's argument-error code: 2 for `mirage preflight`, `render-sweep`, `portal-matrix`, `liquid-inventory` and
`liquid-conformance`, 1 for every other command.

In a command that accepts `--json`, the error is then JSON on stdout. An unknown option has the code
`unsupported_option` in every such command, and a missing catalogue (no `--config` and no `paqvilo.config.yml` in the
working directory, or a `--config` file that does not exist) has the code `CONFIG_NOT_FOUND`; `setup` instead opens the
workspace that creates that file, and `mirage status` and `mirage stop` work on the runtimes of the removed catalogue. Other argument errors keep the code of their command family:

| Commands                                                                        | Code of other argument errors                                         |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Lense commands, Mirage lifecycle (`init`, `start`, `status`, `stop`), `analyze` | `invalid_argument`                                                    |
| `paqvilo init`, `setup`, `doctor --setup`                                       | `INIT_FAILED`, `SETUP_FAILED`, `SETUP_CHECK_FAILED`                   |
| `paqvilo dataverse <command>`                                                   | `DATAVERSE_COMMAND_FAILED`                                            |
| Other direct Mirage commands and public tools                                   | `MIRAGE_FAILED`                                                       |
| Ten Mirage commands under [codes of other failures](#codes-of-other-failures)   | `MIRAGE_FAILED`, or the error's own code                              |
| A public Mirage tool's `--help` with an invalid argument beside it              | `INVALID_ARGUMENT`                                                    |
| `mirage trace`                                                                  | `InvalidArguments` ([request tracing](../mirage/docs/tracing.md#cli)) |

`mirage demo`, `acceptance`, `parity-suite`, `baseline-suite`, `enrich-reference`, `reference-parity`, `verify` and
`functions-host` take `--json` only with `--help`, where their argument errors are JSON on stdout too. Without it each
answers one line on stderr, such as `--json applies only with --help, where mirage verify prints its help as JSON.`
(`mirage demo` puts `Mirage demo:` before it).

A rejected duplicate option is `invalid_argument`.

`paqvilo mirage inspect` and `paqvilo lense mirage inspect` are one command: the same help, report, exit status and
error document, with the code `invalid_argument` for a wrong option or value, `configuration_error` for a catalogue or
project that cannot be used and `command_failed` for a failure of the inspection itself, beside the codes that name their
cause. For a site with `mirage.project` it reports that project, as `mirage start` runs it; `--source`,
`--solution-root`, `--solution-order`, `--data-model`, `--authorization-model` or `--bootstrap-version` inspects the portal
source instead. So does `--deployment-profile` when the project configures no
[deployment profiles](../mirage/docs/deployment-profiles.md#select-a-profile-locally); otherwise it selects one of them.
`--source` without `--site`, `--config`, `--env` or `--source-profile`, and without `PAQVILO_SITE` or `PAQVILO_ENV`,
reports that folder with the Solution roots given beside it: the catalogue in the working directory is not read.
`--source` and `--project` without `--site` and `--env` work beside a catalogue that cannot be used.

#### Codes of other failures

`mirage app-inventory`, `capture-configuration`, `capture-data`, `capture-web-files`, `compare-data`, `compare-hosted`, `compare-profiles`, `corrections`,
`dotnet-builds`, `local-resources`, `plugins`, `reset` and `scene` print the code of the error itself, also for a failure after the arguments
were accepted, and `MIRAGE_FAILED` only when it has none:

- `RuntimeUnreachable`, `RuntimeNotMirage`, `RuntimeConnectionLost`, `RuntimeTimeout` or the code that the runtime answered
  with, from a command that works on a running Mirage.
- `caution_environment`, `sign_in_required`, `unusable_capture` and the other
  [codes of the comparison commands](../mirage/docs/hosted-comparison.md#error-codes).
- `InvalidCorrections` and `InvalidDeploymentProfile` for project files that cannot be used.
- The code of Node.js for an error of the operating system, such as `ENOENT`.

`mirage inspect` and `mirage trace` have codes of their own, as described above. The other direct Mirage commands and
public tools print `MIRAGE_FAILED` for such a failure too.

### Errors about names, files and ports

- An unknown `--profile`, `--deployment-profile`, `--portal`, `--site`, `--env` or `--preset` lists the configured ones, close matches first.
  An unknown `defaultPersona` of a startup profile lists the personas, the closest keys first.
- A refused catalogue setting starts with the file that holds it, `paqvilo.config.local.yml` when the personal file is
  the cause: `paqvilo.config.yml: sites.contoso.mirage.port must be ...`. A refused project setting starts with
  `Project file <path>:`. A file that is not valid YAML or JSON is named with the position, never with its content; this
  includes the `--manifest`, `--catalogue`, `--connection` and `--registration` files of `paqvilo dataverse`, which must
  hold a JSON object and may start with a byte order mark, and the `--state` file of `mirage data` and `mirage serve`.
- A configuration file that is a folder or cannot be read is named with that problem:
  `paqvilo.config.yml is a directory; give a file path.`
- A path that cannot be read names its option: `--source portal cannot be accessed (permission denied); check its
permissions.`
- A missing input file, such as `--project` or `--resource-map`, is named with its option and resolved path. A session
  discovery file that cannot be used names `--session`, the path and `paqvilo lense agent sessions`.
- A port in use names the port, `--port 0` and the `paqvilo mirage whoami --url` command that shows whether a Mirage
  uses it. A port that Windows refuses is reported with both causes: another program, such as IIS, holds it exclusively,
  or it is in a range that Windows reserved. The message has the `netsh` command that lists those ranges.
- A Secret environment variable with a plain value names the Solution file, startup profile, project file or deployment
  profile that holds the value, and never the value.

On a Node.js version older than 26.13.1, every command prints the found and the required version and exits 1 (code
`unsupported_node` with `--json`). On a newer major version it prints one warning line on stderr and continues.

## Defaults and validation

- Lense settings resolve from explicit flags, shell `PAQVILO_*`, `.env`, `paqvilo.config.local.yml`, then the catalogue
  ([precedence](configuration.md#personal-settings-and-worktrees)). A Mirage project file takes personal values from
  [`<name>.local.yml`](configuration.md#personal-project-settings) beside it. Every command rejects an empty or blank option value
  (`--source ""`, as a script with an unset variable passes) rather than falling back to a default. The one exception is
  an empty resource search, which means no filter.
- `mirage inspect` checks the startup preset and the same settings as `mirage preflight` (observed behaviour, data packs,
  operation modes, connections) and fails with the same message. It reads the Solutions a start would use, from
  `--solution-root`, the catalogue or discovery, and reports them in `solutionLayers`, `solutionData`,
  `solutionMetadata` and `diagnostics`. Like `mirage preflight`, it reads the parsed Solution files that an earlier start
  stored beside its state and writes none; `solutionData.cache` counts them.
- `--corrections all|faithful|none` on `mirage start`, `dev`, `serve`, `preflight`, `inspect` and `render-sweep` selects
  which [local corrections](../mirage/docs/corrections.md#choose-what-a-run-applies) of the site apply.
- `--state FILE` is used as given by `mirage start` and `mirage serve`. Only a `mirage serve --project` that runs several
  portals at once gives each its own folder: `DIR/FILE` becomes `DIR/<portal>/FILE`. `mirage preflight` without
  `--portal` checks the file of the default portal there.
- Argument mistakes are rejected before source reads or startup where the command can check them independently; Mirage
  `data --rows` and `--count` are checked even when the selected catalogue or project is missing.
- `resources`: 100 results at offset 0 by default; `--limit` is 1–500.
- Browser: Edge unless configuration overrides it. `--headed` and `--headless` conflict. `--debug-port` is 0–65535; 0
  turns debugging off.
- Ports: `setup` and `mirage demo` pick a free loopback port. Catalogue Mirage lifecycle commands and
  `mirage serve --config --site` use the site's `mirage.port`, else 8787; `--port 0` picks a free port. A project file's
  [`port`, `stateFile` and `browser`](configuration.md#port-state-file-and-browser) win over the catalogue's and yield to
  the options.
  `--startup-timeout` defaults to `mirage.startupTimeout`, else 120000 ms (1000–600000).
- `--node-heap` (`mirage start`, `dev`, `serve`) sets the heap limit of the runtime process in MB and wins over
  `mirage.nodeHeapMb`. `--no-pre-start` (`mirage start`, `dev`) skips the `mirage.preStart` commands. See
  [start commands and limits](configuration.md#start-commands-and-limits).
- With `NODE_USE_ENV_PROXY=1` or `--use-env-proxy`, the commands add `127.0.0.1`, `localhost` and `::1` to `NO_PROXY`, so
  requests to local runtimes never go to the proxy.
- Node options of the `paqvilo` process itself, such as `node --import ./hook.mjs node_modules/paqvilo/bin/paqvilo.mjs`,
  also apply to the tools and Mirage commands it starts in a second process. Inspector (`--inspect`) and watch options
  stay with the first process.
- `mirage serve` runs the server alone. `mirage dev` opens a development browser or attaches to one via
  `--cdp-url`. An attached browser remains yours. Direct Mirage source commands select a portal
  with `--portal` and `--project`; a plain `--source` directory has no portal choice.
- `data generate` takes `--pack` and `--count`; `data scaffold` does not. `data scaffold` generates rows only for tables
  whose Solution metadata it finds (the rest are listed in `referencedWithoutMetadata`), and not for link tables whose
  primary key no Solution states (`linkTablesWithoutKey`); `--rows 0` creates no ordinary rows, but persona rows required
  by exported web roles are still created.
- `map` writes mapping reports unless `--no-write`. `list` may persist an ignored Solution-discovery cache and reports
  the files it wrote in JSON `writesFiles`.
- `mirage stop` waits until the selected runtimes have exited. `--timeout <seconds>` (1–3600) limits that wait: a runtime
  that still runs then is not ended and keeps its records, `stop` names its PID, address and the next step and exits 2,
  with `MIRAGE_STOP_TIMEOUT` in `errors`.
- `mirage stop --port <n>` also exits 2 when a Mirage still answers on that port that the other options do not select, with
  `MIRAGE_STOP_PORT_IN_USE` in `errors`; it is not stopped.
- Which runtimes `mirage status` and `mirage stop` select:
  [Mirage in the Lense browser](../mirage/docs/toolkit-integration.md#which-runtimes-status-and-stop-select).
- `mirage whoami` asks only loopback addresses. `--url` also takes one without its scheme (`localhost:8787`) and cannot
  be combined with `--config`, `--site` or `--env`.
- An output must not overwrite a file that the command reads, also through a link. The command refuses it before anything
  is written, and the message names the path or the option.
  - `compare-hosted`, `compare-data`, `corrections`, `bootstrap-report`, `liquid-inventory`, `render`, `render-sweep`,
    `portal-matrix`, `baseline-suite`, `parity-suite`, `local-resources`, `data generate`, `data scaffold` and
    `lense model-driven dev` keep the files that their options name and those that the selected configuration names: the
    catalogue or project file with its personal files (`.env`, `paqvilo.config.local.yml`, `<project>.local.yml`),
    deployment profiles, corrections, dataset files, data packs, local resources and signing keys, also when only the
    linked project names them. The comparisons also keep their captures, and `parity-suite` its scenario plans.
  - `reference-parity` keeps its plan, `liquid-conformance` its suite and rules, and the Dataverse commands with `--out`
    their manifest, catalogue and connection file. `dataverse plan` also keeps the form and view XML files that the
    manifest names. `dataverse apply`, `data-apply`, `scope-solutions` and `export` refuse every `--out` file that exists.
  - Reports, rendered HTML, suite evidence, downloads and data states must lie outside the portal and Solution source
    folders. When a source is the whole checkout, `portal-matrix`, the two suites and the data commands can write below
    its `.paqvilo/`.
  - `mirage start`, `serve`, `render` and `reset` refuse a state file that is one of these configuration files, such as a
    dataset file.
  - `local-resources fetch --refresh` replaces only a file that `local-resources.json` records as a download.
  - `mirage init --force` replaces an earlier project file only: a file with a `version` and `portals`, or whatever lies
    at the place of the site's own project file.
  - Dataverse `connect` needs separate registration and secret files, also with `--consume-secret-file`.
  - Two commands replace files on purpose. `dataverse export --unpack DIR` unpacks into a folder that can hold files, and
    is not checked: unpacking again into the same folder is the normal update. `parity-suite --reclassify FILE` rewrites
    the report that it reads.
- `list` output and Dataverse connection inspection redact URL query values and fragments in what they print; stored
  settings are unchanged.
