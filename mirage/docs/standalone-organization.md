# Apps and APIs without a portal

Mirage can run Power Pages, solution-based model-driven apps, or an organization API without a Power Pages export. A
model-driven runtime and an API listener share one organization, record pipeline and security model. An API-only runtime
has no portal renderer or app shell.

Create `mirage.project.yml` in your project:

```yaml
version: 2
runtime:
  kind: model-driven
simulation:
  level: dry-run
solutions:
  - id: core
    path: ./solutions/Core
dataPacks:
  - id: fixtures
    module: ./pack/pack.mjs
dataverse:
  enabled: true
  port: 0
  tls: false
```

Select existing exported Solution folders and explicitly trusted pack modules. Each `dataPacks` `id` must equal the id
the module declares, or startup fails. Remove `dataPacks` if none are needed. Solutions supply table, relationship,
form, view and app definitions; packs supply your local data and trusted handlers. To run supported form JavaScript,
command actions and standard field PCF controls, explicitly enable
[trusted Solution extensions](model-driven-customizations.md). No `portals`, website record, portal origin or live
reference is required. To run several organizations with the same users, use
[`tenants`](toolkit-integration.md#several-organizations-behind-one-authority) of a catalogue.

```sh
npx --no-install paqvilo mirage inspect --project ./mirage.project.yml --json
npx --no-install paqvilo mirage serve --project ./mirage.project.yml --port 0
```

Inspect reports imported applications, tables and diagnostics. Serve prints the loopback workspace and API addresses.
Open the reported `adminUrl`, then **Project setup** for configuration. Stop a foreground runtime with Ctrl+C. Use the
same project file for [background lifecycle commands](../README.md#pick-the-session-that-fits):

```sh
npx --no-install paqvilo mirage dev --project ./mirage.project.yml
npx --no-install paqvilo mirage start --project ./mirage.project.yml --json
npx --no-install paqvilo mirage status --project ./mirage.project.yml --json
npx --no-install paqvilo mirage stop --project ./mirage.project.yml
```

`dev` opens a dedicated local browser; it does not attach a live portal or apply source overlays to a deployed page. An
API-only browser opens Administration. Reusing a background runtime preserves its ownership when the development browser
closes. `start` prints `Live writes: do not apply (a model-driven runtime has no live environment)` and, at `dry-run`,
`State: not persisted (dry-run keeps state in memory)`; `serve` reports the level in its `simulation` field. When the
project file has been deleted, `status` and `stop` with the same `--project` still select the runtimes recorded for it
and say that the file no longer exists.

A catalogue site whose `mirage.runtime.kind` is `model-driven` or `dataverse-api` starts the same runtime with
`--config FILE [--site ID]` (default: the catalogue's default site), using that site's `solutionRoots` and `dataPacks`.
`--runtime dataverse-api` with `--config` or `--site` of a Power Pages site starts an organization with that site's
`solutionRoots` and `dataPacks`; without `--config`, `--site` and `--project` it starts an empty organization that
belongs to the folder ([which runtimes status and stop select](toolkit-integration.md#which-runtimes-status-and-stop-select)).

`mirage bootstrap-report` and `mirage preflight` accept the same project file or catalogue site
([bootstrap report](bootstrap-and-sources.md#bootstrap-report)).

A version 1 project file with an unknown key still loads; `inspect` and the runtime's diagnostics report
`PROJECT_CONFIG_KEY_UNKNOWN` (`Unknown project configuration key '<key>' is ignored.`).

## Companion services

A `dataverse-api` or `model-driven` runtime can launch [trusted local companion services](data-packs.md#companion-services).
Set `sites.<id>.mirage.companionServices` in the catalogue or a top-level `companionServices` list in a version 2
project. The project's list wins. Paths resolve from the file that declares the list. This example assumes a
worker that binds to `127.0.0.1` on the supplied `PORT` and a Solution defining `sample_ServiceUrl`.

```yaml
companionServices:
  - name: worker
    command: [node, index.mjs]
    cwd: services/worker
    readinessPath: /ready
    admin: false
    environmentVariables:
      sample_ServiceUrl: '${origin}/messages'
```

`mirage start --project ./mirage.project.yml --json` waits for every service's readiness probe. Check
`runtime.startupPreset.companionServices` for `ready`. The worker receives the local workspace origin in
`MIRAGE_PORTAL_ORIGIN`, the administration origin in `MIRAGE_ORIGIN`, and the Dataverse and authority URLs when the
HTTP API is enabled. Enable the API to use local Entra application credentials or a
[managed identity](data-packs.md#companion-services) (`managedIdentity: true`). `inspect` does not start commands.
With `logFile: true` the worker's output goes to `.paqvilo/mirage/companions/worker.log`.
With `outbound: loopback-only` its [calls to other hosts are refused](data-packs.md#outbound-guard).

The runtime owns these children. A failed launch closes started services. An unexpected exit stops the service
group and marks the runtime unavailable for reuse. Stop the runtime before changing its service definitions.
`mirage stop --project ./mirage.project.yml` closes the children and restores the previous environment values,
operation modes, plug-in rule flags and outbound policy. Temporary overrides stay out of the checkpoint.

## Shared composition

Both hosts (the Power Pages simulator and this standalone runtime) compose the organization through
`composeOrganizationHost` in `mirage/lib/organization-host.mjs`, so they share one implementation of the pack handler
maps, the operation and plug-in catalogues, the providers (`api.providers`: storage router, message buses, outbox,
connector runtime, secret resolver when `secrets` is configured, service fixtures, Power Fx evaluator and declared local
services; each pack provider factory is called once), the organization runtime, its backend and the Dataverse API with
managed identity. Selecting `clr` for a plug-in step through `PATCH /_sim/api/config` prepares that step's trusted CLR
runtime first and refuses the change if it cannot. Repeated `*_NOT_SIMULATED` diagnostics from one extension install are
reported once per code, with the tables they name.

Every request runs in one request context (`mirage/lib/request-context.mjs`). An incoming `x-ms-correlation-request-id`
(1 to 128 letters, digits, `.`, `_`, `:` or `-`), or else the request's own id, becomes its `correlationId`; committed
events, plug-in web hooks, asynchronous jobs and row-triggered flows started by the request report it. `createSimulator`
accepts `clock`, `ids` and `scheduler` (`fixedClock`, `sequentialIds`, `createScheduler` from `paqvilo/mirage/testing`)
on both hosts. The local identity provider and portal sign-in use the same clock, so a fixed clock far from wall time
still signs in.

The standalone runtime loads `deploymentProfiles` like the Power Pages host: the default profile (or the pin saved in
state) supplies environment variable values and connection reference bindings to the Solution data, the preflight source
graph and `GET /_sim/api/environment` (`profileSelection`). Switching profiles at run time
(`PUT /_sim/api/environment/profiles`) is a Power Pages host feature and answers 501 `NotImplemented` here. Source reloads re-register
Solution components and reject a scan with new errors, as described in
[sources and bootstrap](bootstrap-and-sources.md); `reload()` rejects with `SOURCE_RELOAD_REJECTED` (409) and its
`details.diagnostics` list the new errors.

`GET /_sim/api/status` adds `inventory` (Solution inventory counts per component and level), `providers` (descriptors,
never values or secrets) and `services` (service fixture records).

## Choose a surface

| `runtime.kind`  | Available surfaces                                                                              |
| --------------- | ----------------------------------------------------------------------------------------------- |
| `power-pages`   | Portal rendering, portal visitor personas, model-driven apps and optional organization HTTP API |
| `model-driven`  | Imported model-driven apps and optional organization HTTP API; no portal rendering              |
| `dataverse-api` | Organization HTTP API and local administration; no portal rendering or app shell                |

For API only, set `runtime.kind: dataverse-api`. The HTTP API is enabled by default for that profile; `inspect`, `serve`
and `start` refuse `dataverse.enabled: false` there with "A dataverse-api runtime requires its HTTP API to be enabled:
remove dataverse.enabled: false." (exit 1). For model-driven apps without an external API listener, use
`runtime.kind: model-driven` and `dataverse.enabled: false`. The shared organization core still handles the app's
records and staff security. `runtime.defaultApp` selects an imported application for a model-driven surface, by its
GUID or its AppModule unique name (any letter case); omit it to use the available default. Use the unique name when
the export omits `<appmoduleid>`: Mirage then derives a local GUID that no organization has. A name no imported
application has, or that two have, is refused. The Mirage Site Manager provider is available on Power Pages runtimes and derives
its records from the selected export.

Standalone projects accept a root `platform` block, for example
`{ QueryLinkEntityLimit: 50 }`. The settings are validated
before startup and compose the same organization store as programmatic `platform` options.
`GET /_sim/api/platform-settings`, runtime status and configuration expose effective values and origins. Local instance
overrides use `PATCH /_sim/api/platform-settings`; delete a named override to return to the project value. The
organization HTTP listener also composes the `dataverse.managedIdentity.mode` adapters (`appservice`, the default,
`imds` and `arc`) on both standalone profiles. With that listener disabled, administration reports the managed identity
adapter disabled. App Service secret headers are revealed only on the first identity administration read; routine status
never discloses them.

## Configure through the browser

1. Open `/_setup/` on the administration address (`adminUrl`) and choose the runtime surface, imported default app,
   simulation level, Solution folders and explicitly trusted packs. Existing configurations keep their omitted
   simulation setting until you change it. New guided configurations select dry run.
2. Start or restart Mirage. Configuration saves do not change a running level, switch its source or flush in-memory
   edits. Administration shows the effective surface, persistence level and exact pack DATA targets.
3. Open **Organization identity & API** in `/_sim/` on the administration address. Create staff users with explicit
   roles, then select a staff session for model-driven testing. Register a separate application for an integration
   client. Copy a generated client secret when it is shown once; subsequent reads contain its hint only. Certificates
   and federation accept public material. Use local simulated credentials; no live Entra identity or credentials are
   imported.
4. Open **Model-driven apps** when that surface is enabled. The top-right profile avatar opens the staff selector and
   displays roles. Staff roles, row ownership and field security apply to reads, lookups and writes. **Local
   administrator** is an explicit development bypass. A disabled, deleted or expired staff session fails; select a valid
   identity or explicitly reset it. Inspect the effective persistence level and target files in Administration.
5. For API clients, copy the reported organization URL, authority and scope from Administration. Obtain an access token
   for the registered application and use the [SDK setup](dataverse-api.md#connect-an-sdk). API tokens, model-driven
   staff cookies and portal visitor cookies are separate identities.

Dry run permits in-memory record edits and disables schema changes. Simulation writes existing records to declared pack
DATA files. Deep simulation also permits schema changes at declared schema/new-table destinations. Tables without a DATA
owner remain read-only in file-backed modes. Control-plane identity settings and hashed credentials stay private,
outside pack DATA. Read the complete [simulation level contract](simulation-levels.md) before enabling file-backed
writes.

Administration links follow the runtime's capabilities. API-only profiles offer no portal or model-driven links;
standalone profiles offer no portal personas, live-reference bridge or page-render controls. `GET /_sim/api/status`
exposes `runtime`, `capabilities`, `links` and `simulation`; `GET /_sim/api/simulation` reports persistence destinations
and readiness. These are local control-plane endpoints protected against cross-origin mutations.

## Validate your project

Keep organization data, captured metadata, connection details, scenarios and acceptance tests in your separate project.
Use invented fixtures for reusable toolkit tests. Verify the specific app navigation, form/view/control support,
identities, reads and mutations your integration needs. A discovered operation or imported app is not proof of complete
platform parity. See [model-driven limits](model-driven-apps.md),
[API evidence](dataverse-api.md#record-and-compare-web-api-responses) and
[project extensions](../../docs/project-extensions.md).
