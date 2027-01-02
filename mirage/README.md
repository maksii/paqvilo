# Mirage

![Mirage: a simulated portal shown as a solid page above its shifting reflection.](../docs/assets/mirage-visual.png)

Mirage is a local simulator. It serves Power Pages exports, solution-based model-driven apps and a simulated Dataverse
organization API on loopback addresses, with its own local data. Forms, lists, settings and permissions come from the
exported sources and Solution metadata; personas, datasets and project rules come from data packs that your project
registers explicitly.

Mirage does not deploy, upload, run PAC or contact a live environment unless you ask for an explicit reference read or
enable live writes. Local rendering covers selected platform contracts: see the [coverage matrix](../docs/coverage.md),
and claim parity only where replay cases built from recorded reference captures prove it
([test kinds](../docs/test-kinds.md)).

[Getting started](../docs/getting-started.md) | [Configuration](../docs/configuration.md) |
[Mirage reference](docs/README.md)

## Start a runtime

From your project, with a catalogue (`paqvilo.config.yml`), no other step is needed:

```sh
npx --no-install paqvilo mirage dev --config ./paqvilo.config.yml --site portal
```

`mirage init` writes the same selection as a Mirage project file (`.paqvilo/mirage/<site>.project.yml`) and prints the
`dev` command that uses it with `--project`. Use a project file (with its own `port`, `stateFile`, `browser` and a personal `<name>.local.yml`) to share or pin a runtime selection, in CI, or for apps
or APIs without a Power Pages export ([standalone organization](docs/standalone-organization.md)); the catalogue form
never reads it.

## Pick the session that fits

| Command                        | What it does                                                                                   |
| ------------------------------ | ---------------------------------------------------------------------------------------------- |
| `demo`                         | Copies a populated, editable example and opens the development browser                         |
| `init`                         | Writes a per-site Mirage project file from your catalogue, for use with `--project`            |
| `dev`                          | Starts runtimes and opens the development browser; stops the runtimes it started when it ends  |
| `start`                        | Starts owned runtimes in the background                                                        |
| `status`, `stop`               | Inspects or stops the background runtimes of one selection (see below)                         |
| `whoami`                       | Asks a loopback address which Mirage serves it ([runtime identity](docs/runtime-identity.md))  |
| `serve`                        | Runs one foreground runtime without the development browser; stop with Ctrl+C                  |
| `inspect`                      | Prints what the importer read from the sources (`--json`)                                      |
| `data`                         | `data scaffold` and `data generate` write local datasets ([data packs](docs/data-packs.md))    |
| `capture-data`, `compare-data` | Take declared rows from the hosted site into a dataset file ([rows](docs/hosted-data.md))      |
| `scene`                        | Runs and monitors [scripted activity](docs/scenes.md) in the current workspace                 |
| `preflight`                    | Reports missing prerequisites for a scenario ([preflight](docs/capabilities-and-preflight.md)) |
| `trace`                        | Reads the activity of a running runtime ([request tracing](docs/tracing.md))                   |
| `operations`                   | Lists or changes operation modes ([operations](docs/operations.md#from-the-command-line))      |

`paqvilo mirage --help` lists the other tools (render, inventories, parity and verification runners), `--state-dir` and
the `setup` alias; every command answers `--help` with its own options.

Use `status` to check the [selected runtimes](docs/toolkit-integration.md#which-runtimes-status-and-stop-select)
before you run `stop` with the same options. Paqvilo stops only selected background runtimes whose ownership it can
verify on this host. Stop a foreground `serve` process with **Ctrl+C** in its terminal. Both commands list other
toolkit-owned runtimes in the same state folder under `others`.

```sh
npx --no-install paqvilo mirage status --config ./paqvilo.config.yml --json
npx --no-install paqvilo mirage stop --config ./paqvilo.config.yml --site portal
npx --no-install paqvilo mirage serve --source ./portal-export --solution-root ./solutions/Core --port 0
```

Run lifecycle commands with the same catalogue or `--project` that started the session. A runtime that was already
running before `dev` keeps running when the browser closes. A multi-portal catalogue runs one runtime per site, each
with its own state and session cookie.

`start` prints a stop command. It is the shortest one that selects only what was started: the project or catalogue,
the site or portal, the actual `--port`, and `--state`, `--runtime`, `--source` or `--repo` only where `stop` would
select something else without them. Copy it exactly. An encoded `node -e` form preserves the working directory when
needed and protects characters the shell would otherwise interpret. A long command refers to a payload file in the runtime's ownership state directory under ignored
`.paqvilo/`; replay checks its size and digest and fails if the file is missing or changed. Keep that directory under
your own control. A printed command keeps working when you edit the catalogue or the project file after the start, for
example the site's runtime kind, source or project: `--port` with the site or project selects the recorded runtime. This
also works after you renamed or removed the site. A stop selects no runtime whose record contradicts an option you give.

## Addresses and sign-in

`serve` and `status --json` report the portal address, `adminUrl` (the `/_sim/` administration workspace) and, on the
Power Pages host, `appsUrl` (model-driven apps at `/main.aspx`); `start` and `dev` print the first two. A browser
navigation to `/_sim/` on the portal address redirects to `adminUrl`. Each address is a separate loopback origin; see
[simulation administration](docs/sim-administration.md).

By default, portal requests start anonymous. Sign in through the portal's sign-in page, Lense **Tweaks**,
`/_sim/`, `simulator.signIn()` or the [testing helpers](../docs/public-api.md#test-many-visitors-concurrently). The
session is a per-runtime cookie, so signing one browser in never signs another in.
[Persona catalogues](docs/persona-catalog.md) group test identities and isolated setups.

## Data and persistence

A new state holds the exported configuration and empty business tables. Generate rows with `mirage data scaffold`, or
supply your own scenarios in a [data pack](docs/data-packs.md). The [simulation level](docs/simulation-levels.md)
decides whether record edits stay in memory (`dry-run`) or are written to declared pack DATA files (`simulation`,
`deep`). Large states use streamed checkpoints; see [state storage](docs/state-storage.md).

## Debugger trailers

Mirage appends debugger metadata to exported scripts, stylesheets, inline scripts and model-driven client resources. Set
`mirage.sourceMaps: false` on a catalogue site, or `sourceMaps: false` in a Mirage project, to serve the original bytes
(applies on restart). The catalogue's top-level `sourceMaps` controls Lense overlays separately. Source maps stay on
loopback even when a gateway serves the site.

## Boundaries

To serve a site through a private gateway, [list its HTTPS origins](docs/runtime-identity.md#public-names-of-a-site)
and preserve the original `Host` header. Verify that `/_sim/` returns 403 through the gateway. The local identity
provider requires a browser on the machine running Mirage.

Local data and configuration changes in `/_sim/` stay in Mirage. On a Power Pages runtime, **Live connection** can
route page and data requests through a connected browser to a real portal. Use it only with permission for that
portal and identity. Live create, update and delete require both `--allow-live-writes` and the `/_sim/` live-writes
switch. Neither authorizes you to change live data.
Project data, personas and tests belong in a separate project: see [project extensions](../docs/project-extensions.md)
and the [project starter](../examples/project/README.md).
