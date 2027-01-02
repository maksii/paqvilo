# Public programmatic API

The entry points below are Paqvilo's supported programmatic API. Removing or incompatibly changing a
listed export requires a major version change; `test/fixtures/public-api.json` pins the guaranteed
names. Modules reached through the `./mirage/*` and `./lense/*` wildcard exports (for example
`paqvilo/mirage/lib/data.mjs`) are implementation details, with three exceptions that `test/public-api.test.mjs`
keeps working: `paqvilo/mirage/lib/code-apps-client.js` (the same client and configuration as `paqvilo/mirage/code-apps/client`),
`createSimulator` from `paqvilo/mirage/server.mjs` and `loadCatalogue` from `paqvilo/lense/config.mjs`.
Use the shorter imports below in new projects. Both the checkout tests and the installed package smoke test
check the types of pinned exports and verify that compatibility imports share the same bindings.

| Import                            | Exports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paqvilo/mirage`                  | `createSimulator`, `DataStore`, `DataError`, `readStateFile`, `copyState`, `stateFileHolder`, `initialState`, `discoverSolutionRoots`, `resolveSolutionRoots`, `importSolutionData`, `readSolutionPluginAssemblies`, `applySolutionData`, `migrateScenarioState`, `discoverPacks`, `loadPack`, `presetLibrary`, `loadProjectConfig`, `loadCompanionServices`, `createMirageContext`, `loadSourceGraph`, `modelDrivenInventory`, `resetState`, `preflight`, `checkCorrections`, `resolveObservedSettings`, `readProfileCorrections`, `buildPlugins`, `buildDotnetProjects`, `findDotnetSdk`, `keepIdleConnections` ([your own listeners](../mirage/docs/data-packs.md#your-own-listeners))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `paqvilo/mirage/acceptance`       | `runAcceptance`, `waitForRecords`, `verifyParity`, `compareReferenceContracts`, `simulatorBackgroundRequest`, `observePageLifecycle`, `observeContextLifecycle`, `observeBrowserPolicyDiagnostics`; browser launch (`browserChannel`, `browserLaunchOptions`, `captureLaunchOptions`, `windowsLaunchOptions`, `BROWSER_HANG_GUARD_MS`, `CHROMIUM_DISABLED_FEATURES`, `CHROMIUM_DEFAULT_DISABLED_FEATURES`); fingerprints and evidence (`sourceFingerprint`, `cachedSourceFingerprint`, `implementationSourceFingerprint`, `cachedImplementationSourceFingerprint`, `stateFingerprint`, `implementationEvidence`, `observedEvidence`); request and navigation classifiers (`reconcileSupersededRead`, `correlateNetworkConsole`, `recordCdpFailure`, `classifyNativeNetworkFailures`, `validateNativeNetworkBaseline`, `classifyNavigationObservations`); runner helpers (`AssetCache`, `validateLivePath`, `decodePagingCookie`, `collectFetchXmlPages`, `escapeXmlAttribute`, `auditQuery`); [rich text](#shell-capture-and-rich-text) (`richTextBody`, `resolveRichTextMode`, `settleHostModal`, `editRichText`, `assertRichText`, `extractManagedRichTextControls`, `findRichTextResource`, `validateRichTextConfiguration`), `observeContext`, `assertLocalRuntime`, `assertReportOutput`, `runBoundedStage`, [`renderSweep`](#sweeping-every-page-from-a-program) |
| `paqvilo/mirage/packs`            | `validatePack`, `loadPack`, `discoverPacks`, `presetLibrary`, `presetDescriptor`, `defineLazyPreset`, `bootstrapPresetLibrary`, `compactBuiltinPresets`, `listPresets`, `resolvePreset`, `configurationPresetDiagnostics`, `assertReadOnlyPath`, `DENIED_ROUTE_PATTERNS`, `validatePlan`, `activatePackDeniedRoutes`, `validatePersonaCatalog`, `mergePersonaCatalogs`, `PACK_EXPORTS`, `validatePackExports`, `collectPackExport`, `packProvides` ([data packs](../mirage/docs/data-packs.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `paqvilo/mirage/fixtures`         | `formatMockRecord`, `mergeDataset`, `findDanglingLookups`, `schemaViolations`, `fieldIndexFromMappings`, `schemaFieldIndex`, `formatViolations`, `assertOfflineState`, `readStateFile`, `stateFileFingerprint`, `importPortal`, `createPortalRenderer`, `generateDataset`, `summarizeDataset`, `generateSchemaDeclarations`, `remapDatasetIdentities`, `comparePluginRegistrations`, `comparePermissionModels`, `buildPermissionModel`, `parsePluginDocument`, `importSolutionPlugins`, `inspectFlowExpression`, `evaluateFlowTriggerConditions` ([row checks](../mirage/docs/data-packs.md#check-preset-rows))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `paqvilo/mirage/testing`          | `signInHeaders`, `signInContext`, `connectRuntime`, `createPortalSession`, `createPersonaSession`, `createPersonaBrowserContext`, `runSessionMatrix`, `runStorageContract`, `STORAGE_CONTRACT_CASES`, `fixedClock`, `sequentialIds`, `createScheduler`, `replayParityDirectory`, `replayParityCases`, `buildParityCases`, `validateParityCases`, `loadParityCases`, `diffParityOutput`, `compareVerificationWitnesses`, `createFixtureRecipes`, `captureCanvasDraftInputContract`, `captureCodeAppContextContract`, `captureCodeAppContextCacheContract`, `captureModelDrivenContract`, `captureModelDrivenControlContract`, `captureModelDrivenDirtyContract`, `captureModelDrivenPresentationContract`, `capturePowerPagesClientContract`, `capturePowerPagesControlContract`, `captureWebApiInputContract`, `webApiInputContractCases`, `webApiScalarReaderCases` (capture and case exports: [frontend contract recording](../mirage/docs/parity-evidence.md#record-frontend-contracts); [replay cases](test-kinds.md#replay-cases))                                                                                                                                                                                                                                                                                                                                |
| `paqvilo/mirage/code-apps`        | `createCodeAppSdkExecutor` ([Code Apps](../mirage/docs/code-apps.md#develop-sdk-apps-with-vite-and-the-workbench))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `paqvilo/mirage/code-apps/vite`   | `codeApps`, `quietDependencySourcemaps`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `paqvilo/mirage/code-apps/client` | `configure`, `getStatus`, `getContext`, `getToken`, `dataClient`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `paqvilo/lense`                   | `loadCatalogue`, `loadConfig`, `loadDevTargets`, `resolveMirageConfig`, `resolveCatalogue`, `analyzeProject`, `analysisRules`, `analysisCapabilities` ([static analysis](static-analysis.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `paqvilo/dataverse`               | `DataverseClient`, `connectedClient`, `loadConnection`, `publicConnection`, `registerApplication`, `connectExistingApplication`, `saveProtectedState`, `loadProtectedState`, `readPowerPagesSites`, `readPowerPagesSite`, `readPowerPagesEdge`, `setPowerPagesSiteVisibility`, `readManifest`, `validateManifest`, `compileManifest`, `planManifest`, `applyManifest`, `publishManifest`, `checkKeys`, `exportSolution`, `completeLookupAuditing`, `scopeSolutionRoots`, `readCatalogue`, `validateCatalogue`, `planData`, `applyData`, `compareData`, `runDataQueries`, `retrieveFetchXml` ([Dataverse toolkit](dataverse-provisioning.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

A listed function or class called without an argument it requires throws (an asynchronous one rejects) with a
`TypeError` that names the call and the argument, such as `TypeError: readStateFile(file) requires a state file path.`
or `TypeError: new DataverseClient({ environmentUrl, token }) requires an options object with environmentUrl and token.`
A `connectRuntime()` handle method does the same and sends no request
(`TypeError: runtime.records(table, query) requires a table logical name.`). Exports whose arguments are all optional
run with their defaults instead. The `capture*Contract` exports of `paqvilo/mirage/testing` are excluded: their source
is pinned evidence, so they do not check their arguments.

`loadCatalogue({ config, cwd })` reads `config`, else `paqvilo.config.yml` in `cwd` (default: the working directory);
when that file does not exist it throws an error with code `CONFIG_NOT_FOUND`. Only a `source` or `project` selection
without `site` runs without a catalogue. `includeLocal: false` leaves `paqvilo.config.local.yml` out, for a test of the
committed values; `.env` and `PAQVILO_` variables still apply, as they do without it.

A function that takes an options object refuses a name it does not know with a `TypeError`, before it reads or starts
anything: `createSimulator(options) does not know the option 'prot' (did you mean 'port'?). It accepts: …`. The message
lists names only, never a value. This covers `/mirage`, `/mirage/packs`, `/mirage/testing`, `/mirage/acceptance`,
`/mirage/fixtures`, `/lense` and `/dataverse`, except `validateNativeNetworkBaseline` and the `capture*Contract` exports. An entry of
`additionalPortals` is checked too, and the message gives its index: `createSimulator(options), additionalPortals[0]`.
`resolveMirageConfig(raw, where)` takes only `configDir`, `sourceRoot`, `sourceDir` and
`analysis` in `where`. `loadConfig` and `loadDevTargets` take `checkSource` and `resolveSources` in their third
argument, not among the selection options.

The methods of what these functions return check their options in the same way, before they send a request or change
anything: the runtimes of `createSimulator` and `connectRuntime` with their `trace`, a portal session, the observers, a
scheduler, `AssetCache`, `DataverseClient`, and `init`, `save`, `readOperation`, `replaceState` and `applyPreset` of a
`DataStore`. An asynchronous method rejects with the `TypeError`: `runtime.state(options) does not know the option
'sumary' (did you mean 'summary'?). It accepts: summary.` The filters of a running runtime (`audit`, `logs`,
`trace.query` and others) may also be a `URLSearchParams`, whose names are checked too. The second argument of a
session's `request` and `json` takes the options of `fetch`, with `duplex` and `dispatcher` of Node.js. Not checked are
the options of the record methods of a `DataStore` and of its `transact`, which the runtime itself uses.
`runtime.createSession` takes no `origin` or `fetchImpl`: a session belongs to its runtime.

`browserLaunchOptions` and `windowsLaunchOptions` take everything that
Playwright launches with, including a device descriptor such as `...devices['Desktop Edge']`.

Every entry point ships TypeScript declarations. A misspelt option is an error in the editor too. Documents whose
fields depend on your sources, such as the state or a report, have open types. With `DOM` in `lib`, the declarations
outside Code Apps need neither `@types/node` nor `skipLibCheck`. If your `lib` leaves out `DOM`, add `@types/node`
and include `"node"` in `compilerOptions.types` for `fetch`, `URL` and `AbortSignal`. The Code Apps entry points
also use types from `vite` and `@microsoft/power-apps`.

The acceptance and testing functions take the pages, contexts and browsers of your project's own `playwright-core` or
`playwright`, also of another version than the one Paqvilo installs, and what they return has your types. The parameter
of the `prepareContext` option has the type `any`: write `(context: BrowserContext) => …` to name yours. If your code
imports `playwright-core` itself, its types need `@types/node` (with TypeScript 6 also `"types": ["node"]`) when you
check without `skipLibCheck`. `codeApps(options?)` is the
development-only Vite plugin for a local Mirage workbench, and the client exports are the typed
lower-level APIs for application-owned service adapters.

A simulator in your process uses the heap of that process. For large data sets start it with
`NODE_OPTIONS=--max-old-space-size=8192`, or pass `--max-old-space-size` to its `node` command.

The package also contains data for editors, read by path and not imported: `schemas/catalogue.schema.json`,
`schemas/project.schema.json` and `schemas/corrections.schema.json`, the JSON Schemas of the
[configuration files](configuration.md#check-the-files-in-your-editor).

## Check the corrections in a test

`checkCorrections(options)` returns what `paqvilo mirage corrections --check --json` prints: which
[local corrections](../mirage/docs/corrections.md) still match the source, for every deployment profile. It reads local
files and starts nothing.

```js
import { checkCorrections } from 'paqvilo/mirage';
const { ok, stale, findings, entries } = await checkCorrections({ config: './paqvilo.config.yml', site: 'my-site' });
```

`ok` is false where the command exits 1. It takes `config`, `site`, `env`, `repo` and `sourceProfile`, or `projectFile` with
`portalId`, and `sourceDir` and `solutionRoots` instead of the configured sources. A wrong corrections file rejects with
the message of the command.

## Check the settings of a deployment profile in a test

`resolveObservedSettings(settings, options)` and `readProfileCorrections(settings, options)` answer what a start with one
[deployment profile](configuration.md#observed-platform-behaviour) uses, with what the profile inherits. Both take the
settings that `resolveMirageConfig` returns, for a project in any folder, and read nothing of the portal.

```js
import { readProfileCorrections, resolveObservedSettings } from 'paqvilo/mirage';
import { loadCatalogue, resolveMirageConfig } from 'paqvilo/lense';
const { sites, configDir, sourceRoot } = loadCatalogue({ config: '../contoso/paqvilo.config.yml' });
const { mirage, sourceDir } = sites['my-site'];
const settings = resolveMirageConfig(mirage, { configDir, sourceRoot, sourceDir });
const { observed, values, extends: parents } = resolveObservedSettings(settings, { deploymentProfile: 'dev' });
const corrections = await readProfileCorrections(settings, { deploymentProfile: 'dev' });
```

For an in-memory test, `resolveObservedSettings` also accepts the declarations directly. It follows `extends` and
checks the profile names just as a start does. Use `resolveMirageConfig` first for absolute plug-in source roots or
before reading corrections files so the paths resolve against the right folders.

```js
const result = resolveObservedSettings({
  deploymentProfiles: { default: 'dev', profiles: { base: {}, dev: { extends: 'base' } } },
  observed: { profiles: { base: { loginPath: '/welcome' } } },
});
// result.observed.loginPath is '/welcome' and result.extends is ['base'].
```

`deploymentProfile` is a configured profile, or null for a start without one. Without the option it is the default profile
of the site. An unknown profile is an error that names the configured ones.

- `observed` holds the merged settings. `values` lists each value in it, also each one inside a mapping:
  `{ path: ['headers', 'page', 'x-invented'], value: 'a', profile: 'base' }`. `profile` is null for a value of the site itself. A
  value that `null` removes is in neither, and a setting that nobody states is absent, so its default applies.
- `extends` lists the profiles that the profile extends, the nearest first.
- `corrections` lists the entries that are selected with the profile: `{ id, optional, files }`. `files` are the absolute
  paths of the files that the entry reads, also of an optional one that is missing. A missing file that is not optional
  rejects with the message of a start. Which entries `--corrections faithful` or `none` leaves out is not considered.

What a linked `mirage.project` file states is not part of these settings. To check that, pass one of the `portals` that
`loadProjectConfig` returns instead.

## Test a local client against a Solution

For a local integration test, start `createSimulator` with `runtime.kind` set to `model-driven`,
`solutionRoots` pointing to an unpacked Solution and `dataverse.enabled` set to `true`. This gives
the app and Web API the same records. A `simulation.level` of `dry-run` keeps changes in memory.
Close the simulator in a `finally` block.

The package smoke test in `scripts/package-smoke.mjs` exercises this combination with an invented
Solution. It registers a temporary application, uses the simulator's loopback origin for both
`environmentUrl` and `authorityHost` in `connectedClient`, and calls `verify` before creating a row.
The app reads that same row by ID. Keep `allowLoopback: true` and the generated credentials confined
to this local fixture. No live connection is needed.

## Clock, ids and scheduler

`createSimulator` (Power Pages and standalone hosts) accepts `clock` (epoch milliseconds, a function or
`{ now() }`), `ids` (`{ uuid() }`) and `scheduler`, and shares them with its state store, organization
runtime, asynchronous jobs and committed-work backend; `DataStore` also takes `clock` and `ids` directly. Without a
`clock` of yours, [`simulator.time`](../mirage/docs/time.md) can set, freeze and advance the time.
`paqvilo/mirage/testing` exports:

- `fixedClock(startMs)`: `now`, `advance(ms)`, `set(ms)`.
- `sequentialIds(namespace)`: valid version 5 GUIDs over a counter; `namespace` is an optional GUID.
- `createScheduler({ clock, manual, faults })`: `schedule`, `cancel`, `pending`, `dueUntil`, `runDue`,
  `advance`, `advanceTo`, `drain`, `close`, `status`.

With a fixed clock and sequential ids, row ids, `createdon`/`modifiedon`, audit rows, plug-in trace logs
and web hook payloads repeat byte for byte. A manual scheduler runs durable jobs only on `runDue()` or
`advance(ms)`, which run due tasks in order, one at a time, and return once started tasks have settled
or are blocked. A task is blocked when it awaits a task it queued that is not yet due (such as a
connector retry pause): `status().blocked` counts it, `status().pending` and `drain()` leave it out, and
the `advance(ms)` that makes the queued task due lets it finish. A task that queues and awaits a due task
finishes in the same `runDue()`. Defaults are wall time, random GUIDs and real timers.

[Test asynchronous steps with your own clock](../mirage/docs/dataverse-plugins.md#test-asynchronous-steps-with-your-own-clock)
is a whole test with a manual scheduler.

## Named deterministic recreation

```js
import { createFixtureRecipes } from 'paqvilo/mirage/testing';

const recipes = createFixtureRecipes({
  baseline: { state, epochMs: Date.UTC(2026, 0, 1), namespace },
});
const fixture = recipes.create('baseline');
// Pass fixture.state/clock/ids/scheduler to a fresh local runtime.
// Close that runtime and fixture.scheduler when the project test finishes.
```

Definitions (at most 100) are captured as cloneable data. Each `create` returns fresh state, a fixed
clock, a fresh id sequence and an idle manual scheduler; mutating one fixture affects nothing else.
Recreation does not rewind an active runtime, restore provider closures or resurrect timers: the project
rebuilds providers and tears down the old runtime. Runtime callbacks, shared-memory buffers, views and
WebAssembly memory (also nested in an Error `cause`) are rejected; ordinary array buffers are copied.

## Inspect Solution sources

```js
import { loadSourceGraph } from 'paqvilo/mirage';
const graph = await loadSourceGraph({
  solutionRoots: ['./solutions/Core', './solutions/Extension'],
  solutionOrder: 'explicit',
});
graph.resolve('canvasapp', 'x_inventedapp'); // node from the later selected layer, or null
graph.requirements(); // [{ id, kind, source, status: 'satisfied'|'missing'|'placeholder'|'unsupported'|'disabled', reason }]
graph.summary(); // { nodes, levels, kinds: { kind: { level: count } } }
```

`loadSourceGraph({ solutionRoots, solutionOrder = 'derived', sourceDir, lcid = 1033, bindings })` reads
the roots once (and the portal export with `sourceDir`) into a read-only graph. `bindings` takes
deployment-profile values (`{ connectionReferences: [{ logicalName, connectionId }], environmentVariables }`)
that settle requirements. Node ids are `<kind>:<lower-case key>`. `JSON.stringify(graph)` gives
`{ fingerprint, summary, nodes }` without variable values or connection ids. Kinds and statuses:
[Solution inventory](../mirage/docs/bootstrap-and-sources.md#solution-inventory).

## Model-driven apps and reset

```js
import { modelDrivenInventory, resetState } from 'paqvilo/mirage';
const { apps } = await modelDrivenInventory({ solutionRoots: ['./solutions/Core'] });
apps[0].unsupported; // [{ kind, where, name, table?, reason }]
await resetState({ stateFile: '.paqvilo/simulator/sample/state.json', dryRun: true }); // { cleared, kept, rows, … }
```

See [inventory of the apps](../mirage/docs/model-driven-apps.md#inventory-of-the-apps) and
[reset a state](../mirage/docs/state-storage.md#reset-a-state).

## Preflight

```js
import { preflight } from 'paqvilo/mirage';
const report = await preflight({
  runtime: { kind: 'dataverse-api' },
  solutionRoots: ['./solutions/Core'],
  scenario: { id: 'approval', requires: ['cloud-flow:*', 'table:x_item'] },
});
report.summary.blocking; // 0 when nothing in the scenario's scope blocks
```

`preflight(options)` returns the report of `paqvilo mirage preflight --json` without exiting. It takes
the `createSimulator` options `runtime`, `simulation`, `solutionRoots`, `solutionOrder`, `sourceDir`,
`dataPacks`, `operations`, `environmentVariables`, `deploymentProfiles`, `localServices` and `providers`, plus
`scenario`, `strict` and `env` (where `env:NAME` references resolve; default `process.env`). With `stateFile`,
`preset`, `presetMode` and `startupProfile` it also compares the saved state with the loaded packs. See
[capabilities and preflight](../mirage/docs/capabilities-and-preflight.md).

A running simulator answers the same report for its live state through `simulator.preflight({ scenario, strict })`
and `GET /_sim/api/preflight`, including operation modes saved in `/_sim/`. `simulator.state()` (standalone:
`status()`) carries the registry as `capabilities` and `capabilityReport`. `simulator.settle()` resolves once
every committed-event job (asynchronous plug-in steps, web hooks, row-triggered flows, due scheduled jobs)
has run and the pack providers have settled; await it rather than the store queue.
`simulator.pendingWork()` counts what `close()` still waits for: `requests`, `jobs`, `saves`, `companions` and
`pluginHosts`.

`GET /_sim/api/dashboard` is a read-only, redacted topology and activity document
([health feed](../mirage/docs/sim-administration.md#health-feed)). Its counts come from the runtime's
in-memory counters, start at zero and are not persisted.

## Plug-in builds

```js
import { buildPlugins } from 'paqvilo/mirage';
const report = await buildPlugins({ config: './paqvilo.config.yml', site: 'my-site' });
report.ok; // false when an assembly failed
report.assemblies; // [{ name, status, project, file, sha256, reason?, output?, durationMs? }]
```

`buildPlugins(options)` is [`paqvilo mirage plugins build`](../mirage/docs/dataverse-plugins.md#build-the-assemblies),
and with `check: true` it is `plugins check`. It resolves with the report that the command prints with `--json`
(`schemaVersion`, `ok`, `command`, `builds`, `assemblies`, `diagnostics`). A failed or out-of-date assembly is
`ok: false`; a wrong configuration, an unknown assembly name or a missing .NET SDK rejects.

The options are those of the command: `config`, `site`, `env`, `repo`, `sourceProfile`, `projectFile` (`--project`),
`assembly` (a name or a list), `configuration` and `force`. `onProgress(event)` receives what the command prints while
it works. Relative paths and the default `paqvilo.config.yml` start at the working directory. The builds run your
projects' MSBuild targets, so pass trusted sources only.

## .NET builds

```js
import { buildDotnetProjects } from 'paqvilo/mirage';
const report = await buildDotnetProjects({ config: './paqvilo.config.yml', site: 'my-site', check: true });
report.ok; // false when a build is missing or out of date
report.builds; // [{ name, status, project, folder, reason?, output?, durationMs? }]
```

`buildDotnetProjects(options)` is [`paqvilo mirage dotnet-builds build`](../mirage/docs/companion-builds.md#commands), and
with `check: true` it is `dotnet-builds check`, which builds nothing. It resolves with the report that the command prints
with `--json`. A failed or out-of-date build is `ok: false`; a wrong configuration, an unknown build name or a missing .NET
SDK rejects.

The options are those of the command: `config`, `site`, `repo`, `projectFile` (`--project`), `name` (a name or a list) and
`force`. `onProgress(event)` receives what the command prints while it works. The builds run your projects' MSBuild
targets, so pass trusted sources only.

A setup script asks `findDotnetSdk()` whether an SDK is installed. It looks where these builds look: `DOTNET_ROOT`, `PATH`,
then the standard install folders, those of Homebrew among them. A test for `dotnet` on `PATH` misses such an SDK.

```js
import { findDotnetSdk } from 'paqvilo/mirage';
const sdk = await findDotnetSdk();
if (!sdk.ok) throw new Error(sdk.reason); // no SDK of major version sdk.minimumMajor or later
sdk.command; // the full path of dotnet; also sdk.version and sdk.root, a value for DOTNET_ROOT
```

It starts nothing. `env` replaces `process.env` for the lookup. `paqvilo lense doctor` and `paqvilo mirage inspect` give the
same answer for a site that needs the SDK.

## Persona catalogues

Version 1 [persona catalogues](../mirage/docs/persona-catalog.md), `validatePersonaCatalog` and
`mergePersonaCatalogs` are public. `connectRuntime` adds catalogue management, context launch and
owned-runtime lifecycle; `createPersonaSession` and `createPersonaBrowserContext` select contact-derived
identities and apply isolated setups for tests.

## Render local pages within a budget

Local Liquid rendering has a 60,000 ms budget: `mirage.render.timeLimitMs` in the catalogue, or
`render: { timeLimitMs }` for `createSimulator` and `createPortalRenderer` (1–3,600,000).
`/_sim/api/status` reports the effective value; an overrun returns HTTP 500 with
`local render time limit of <n> ms exceeded`. Liquid yields between nodes and loop iterations, but a
synchronous FetchXML query is checked only after it returns (it stays subject to the query complexity and
join-row limits). Within one render Mirage reuses planned FetchXML and permission-filtered inputs and
indexes GUID equality lookups; it does not cache results or skip plug-in calls, and data or identity
changes invalidate those inputs.

## Start a configured site or project

`createSimulator` starts what `paqvilo mirage serve` starts when you name the configuration instead of its sources:

```js
import { createSimulator } from 'paqvilo/mirage';
const simulator = await createSimulator({ config: './paqvilo.config.yml', site: 'my-site', profile: 'dev-companion' });
const project = await createSimulator({ projectFile: './mirage.project.yml', portalId: 'main' });
```

| Option                         | Meaning                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `config`, `site`               | Catalogue file and site. Pass both. The site may have no portal (`mirage.runtime.kind`).                                 |
| `env`, `repo`, `sourceProfile` | As `--env`, `--repo` and `--source-profile`.                                                                             |
| `profile`                      | ID of a [startup profile](../mirage/docs/data-packs.md#startup-profiles) of the site. Needs a Power Pages site.          |
| `projectFile`                  | A [Mirage project file](configuration.md#standalone-mirage-projects), as `--project`. `extends` is followed.             |
| `portalId`                     | The portal of a project with several, as `--portal`. Default: the project's `defaultPortal`. One call starts one portal. |

- A profile applies its preset, datasets, deployment profile, environment variables, operation modes, plug-in rules,
  Dataverse settings, `providers` and companion services. `close()` stops the companion services and restores what they
  changed. An unknown ID fails with the IDs of the site.
- Use `profile` to start with a profile. `startupProfile` takes a profile that is already resolved, for a launcher that
  passes the rest itself: it applies neither the preset nor the Dataverse settings of the profile. Its `providers` do
  apply, over the `providers` option.
- An option that would have no effect is refused with a `TypeError` that names what is missing: `env`, `sourceProfile`
  and `profile` need `config` and `site`, `repo` needs `config`, and `portalId` needs `projectFile`. A site without a
  portal takes no `env`.
- `startupTimeout`, `preStart` and `nodeHeapMb` belong to the commands that start a runtime. They have no effect here.
- Any other `createSimulator` option can be added and wins over the configuration. `dataPacks` are added to the configured
  packs. An option whose value is `undefined` counts as not passed.
- `dataverse` changes only the fields you pass, and only the fields of `tds` you pass, with and without `profile`:
  `dataverse: { port: 9001 }` pins the port and keeps the applications. A list, such as `applications`, replaces the
  configured one. Without `profile`, passing it also switches the API on unless you add `enabled: false`.
- `providers: { azureEndpoints: … }` alone changes only the endpoint fields you pass and keeps the other providers. Any
  other `providers` option replaces those of the configuration.
- `environmentVariables` changes only the variables you pass beside `profile`, and replaces them all without it.
- The runtime uses free ports and keeps its state in memory, even when the configuration or startup profile sets
  fixed ports or a state file. This covers the main listener, Dataverse (HTTP, TLS and TDS) and the
  [Azure endpoints](../mirage/docs/azure-sdk-endpoints.md). To pin ports in your test, set them in the call
  under `port`, `dataverse` or `providers.azureEndpoints`; the other settings stay. Pass `stateFile` to keep the state.
- `companionServices` replaces the services of the configuration, those of the `profile` included: `companionServices: []`
  starts none. Without a configuration it belongs to a standalone runtime. A portal then takes `companionServices` in the
  body of a `startupProfile`, and refuses a list beside it.
- `companionServices` takes the [shape of the configuration files](../mirage/docs/data-packs.md#companion-services). An invalid entry is
  refused by name before anything starts. Operation groups belong to a configuration: list `operations` instead.
  Relative paths start at `projectRoot`, by default the working directory.
- `companionOverrides` changes declared companion services for this run, and `pluginRules` switches declarative rules
  ([below](#change-a-companion-service-for-one-run)).
- `stateDir` is the folder for the process records and logs of companion services. By default it is the folder of the
  `stateFile` you pass, else of the project's `stateFile`, else `.paqvilo` beside the configuration. Runtimes that run at
  the same time need a `stateDir` each to keep the logs of their services apart.
- `watch: false` in a project file also applies when the site links the project with `mirage.project`.
- A site of a [shared organization](../mirage/docs/toolkit-integration.md#shared-organizations) starts alone. Add its
  siblings with `additionalPortals`.

`preflight` takes the same options, except that its `env` stays the environment that `env:NAME` references resolve in.
`createMirageContext` takes all of them but `profile`, and `config` alone to bind only the packs of a catalogue. Pass `profile` to the context's `createSimulator`. Without it, a
context applies no startup preset.

`loadProjectConfig(file, options)` returns the resolved project file: `runtime`, `portals`, `solutions`, `solutionRoots`,
`references`, `dataPacks`, `diagnostics` and every [project setting](configuration.md#settings-table) such as
`deploymentProfiles`, `uploadedAssemblies` and `pluginAssemblyBuilds`. A portal's `observed` settings are in its
`portals` entry. Paths are absolute. `file` is a path or a file URL. `{ checkSources: false }` resolves paths without
reading them, and `{ allowMissingSolutions: true }` accepts missing Solution folders. `{ includeLocal: false }` reads the
committed files only: it leaves `<name>.local.yml` out, and the `paqvilo.config.local.yml` of a catalogue that the file
`extends`. An invalid file is refused.

### Change a companion service for one run

A test often needs another value than the configuration declares. Name the service and what differs:

```js
const simulator = await createSimulator({
  config: './paqvilo.config.yml',
  site: 'my-site',
  profile: 'integration',
  companionOverrides: {
    functions: { env: { BATCH_SIZE: '1', FEATURE_X: null }, args: ['--timer', 'Cleanup=10s'] },
  },
  pluginRules: { 'simulate-replies': true },
});
```

- `env` and `environmentVariables` add or replace by name, and `null` removes one. A name in `env` is no longer taken from
  `passEnv`. `args` go at the end of the command. `command`, `passEnv`, `plainEnv`, `captureStderr`, `logFile` and
  `timeoutMs` replace the declared value. Values take the same [placeholders](../mirage/docs/data-packs.md#companion-services),
  checks and masking as in the configuration.
- An unknown service name is refused with the names there are. An entry of `additionalPortals` has `companionOverrides` of its
  own.
- `pluginRules` maps rule IDs to booleans. It wins over the startup profile and over the `pluginRules` of its companion
  services, and nothing of it is saved. An unknown rule ID is refused.
- The configuration does not change, so the next call starts the declared services.

`loadCompanionServices` takes `config`, `site`, `env`, `repo`, `sourceProfile`, `profile`, `projectFile`, `portalId`,
`companionOverrides` and `pluginRules`, and returns the services that such a call would start. It starts nothing:

```js
import { loadCompanionServices } from 'paqvilo/mirage';
const [functions] = await loadCompanionServices({
  config: './paqvilo.config.yml',
  site: 'my-site',
  profile: 'integration',
});
functions.command; // as declared, with its placeholders
functions.env.API_URL; // '${dataverseOrigin}/api/data/v9.2/'
```

Each entry has the settings of the service with their defaults, and an absolute `cwd`. A value that looks like a secret reads
`[redacted]`, unless `plainEnv` names it. Change an entry only with `companionOverrides`: the result is a copy.

### Wait for the runtime and its Functions hosts

`simulator.settle()` waits for the work of the runtime itself. With `companions: true` it also waits for each companion
service that is a [local Functions host](../mirage/docs/azure-functions.md):

```js
const { drained, notDrainable } = await simulator.settle({ companions: true, timeoutMs: 120_000 });
```

- A function can write to Dataverse, which starts a plug-in, which sends the next message. `settle` therefore repeats until
  the runtime settled between two readings of every host in which nothing ran or waited.
- `drained` names the hosts. `notDrainable` names the services that have no `/admin/drain`: Mirage does not know whether they
  still work. To find out, it sends `GET /admin/drain` to every service.
- `timeoutMs` is 60,000 by default with `companions`, or `companions.timeoutMs` when that is longer, and at most
  3,600,000. Then the promise rejects with the code
  `SettleTimeout`, and `error.busy` and the message name what is still busy, such as
  `functions: functions 1 Import; messages in orders (2 waiting)`. Without `companions` there is a limit only when you pass one.
- To wait for the runtime's own work as long as it needs and for the services only briefly, give them a limit of their
  own: `settle({ companions: { timeoutMs: 5_000 }, timeoutMs: 120_000 })`. `companions.timeoutMs` counts only the time
  spent waiting for the services; `timeoutMs` still limits the whole call. When the services' limit runs out, `settle`
  waits for the runtime's own work and then rejects.
- The limit holds for the search for hosts and for the waits together. At the limit `settle` cancels the requests that are
  still open, and it starts no other. `error.busy` then names what the service last said was busy, or reads
  `functions: gave no answer before the limit`.
- An answer of a service that comes after the limit is no proof of quiet, also when it says that nothing runs: `error.busy`
  then reads `functions: answered after the limit`.
- `error.side` says whose work was waited for when the time ran out: `runtime` or `companions`. With `side`
  `companions` and a limit of their own, the runtime's work has run.
- When the services' own limit ends and the runtime then fails or runs out of time as well, its error has the one of the
  services as `error.cause`, unless it has a cause of its own.
- It rejects with the code `SettleUnknown` when a service gives no answer because the request fails before the limit, or
  answers with a failure: a status from 500 (except 501), or 403, 408 or 429. So does a host that stops answering as one
  during the wait. Whether that service is quiet is unknown, so do not treat this error as "nothing to wait for". An answer
  that shows that the service has no such endpoint, such as 404 or a page of its own, makes it `notDrainable`.
- It rejects as well when the services have stopped.
- When portal requests are open at the limit, `error.requests` and the message say
  [what each of them waits for](#what-an-open-request-waits-for).
- The calls of [`observeContext`](#observe-your-own-playwright-context) have one limit each in the same way: `settle()` its
  `timeout`, and `result()` and `close()` 15 seconds for all pages, the runtime and the cleanup together.
- Scheduled, deferred and dead-lettered messages do not count. A function that a short `--timer` interval starts again and
  again, or a trigger on a dead-letter queue that keeps failing, can prevent quiet.

### Call as a registered application

`simulator.applicationToken(appId, { resource })` returns an access token of a confidential application of this runtime's
Dataverse directory (`dataverse.applications`, or one registered in `/_sim/`), as its `client_credentials` request would
get it. A test can call the Web API, or a [Functions host with `--auth require`](../mirage/docs/azure-functions.md#require-a-token),
as the application a companion service signs in as, without a secret or a second application of its own:

```js
const { authorizationHeader } = simulator.applicationToken('33333333-3333-4333-8333-333333333333');
await fetch(`${simulator.dataverse.origin}/api/data/v9.2/WhoAmI`, { headers: { authorization: authorizationHeader } });
```

- `resource` defaults to the Dataverse origin. It takes what the token endpoint takes, such as `api://<client ID>`.
- No secret is read, made or stored. The token is a credential of this local runtime: do not log it.
- It is a method of the handle that `createSimulator` returns, so it never asks another runtime or a real directory.
  A test that connects to a running runtime with `connectRuntime` has no such call.
- It throws with the `code` `DATAVERSE_DISABLED`, `DATAVERSE_APPLICATION_NOT_FOUND`, `DATAVERSE_APPLICATION_GRANT` (a
  public client, or one without the `client_credentials` grant), `DATAVERSE_RESOURCE_NOT_FOUND`,
  `DATAVERSE_TRUSTED_AUTHORITY` (another runtime issues the tokens) or `HostEnded`.

### Cancel a start

`createSimulator`, `createMirageContext`, `preflight` and `importSolutionData` take a `signal`:

```js
const controller = new AbortController();
const starting = createSimulator({ sourceDir: './portal', signal: controller.signal });
controller.abort(new Error('The test run ended'));
await starting; // rejects: name 'AbortError', code 'ABORT_ERR', cause: the reason you gave
```

- The start ends at its next phase. A wait for a companion service ends at once.
- Listeners, companion services, file watchers, locks and temporary files of the start are gone when the call rejects.
  What could not be closed is in `error.cleanupErrors`.
- The state file, its journal and the files beside it (`assets/`, `blobs/`, record pages, certificates, keys) are as
  they were before the call, up to and including the wait for companion services. A first start leaves none of them. The
  same holds for a start that fails. Log files of companion services stay, and so does a certificate at a
  `dataverseCertificateFile` that you name, since other runtimes may use it.
- Until the start ends, `<state file>.before-start/` keeps the originals of what it changes. One that could not be put
  back stays there until the next start, and `error.cleanupErrors` names it.
- The signal cancels only the start. It has no effect on a started runtime, its reloads or its profile switches: call
  `close()`.
- A context does not pass its signal on. Give `context.createSimulator` its own.

## The simulator object

`createSimulator` resolves to an object with the members below. "Power Pages" is the runtime of a portal export,
"standalone" the one of `runtime.kind` `model-driven` or `dataverse-api`.

| Member                                         | Runtime     | Meaning                                                                                                                                                                                                                        |
| ---------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `url`                                          | both        | Origin of the runtime, such as `http://127.0.0.1:49152`.                                                                                                                                                                       |
| `origin`, `port`                               | standalone  | The same origin, and its port.                                                                                                                                                                                                 |
| `adminOrigin`, `adminUrl`                      | both        | Origin and start page of the administration.                                                                                                                                                                                   |
| `setupUrl`                                     | both        | The setup page.                                                                                                                                                                                                                |
| `appsOrigin`, `appsUrl`                        | Power Pages | Origin and start page of model-driven, canvas and code apps.                                                                                                                                                                   |
| `appsToken`                                    | both        | Request token of the app pages.                                                                                                                                                                                                |
| `csrf`                                         | both        | Administration token: send it as `x-sim-csrf` with a change to `/_sim/api`.                                                                                                                                                    |
| `portalToken`                                  | Power Pages | Request verification token of the portal pages.                                                                                                                                                                                |
| `server`, `adminServer`, `appsServer`          | Power Pages | The Node.js HTTP servers.                                                                                                                                                                                                      |
| `instance`, `identity()`                       | both        | ID, name and start time of the runtime, and its document at `/.well-known/paqvilo`.                                                                                                                                            |
| `store`                                        | both        | The `DataStore` with the rows. `store.update(table, id, data, { admin: true })` changes one without a permission check.                                                                                                        |
| `state({ summary })`                           | both        | A copy of the state with the runtime's status. `summary: true` leaves the rows out.                                                                                                                                            |
| `status()`                                     | both        | The status without the state, such as `corrections`.                                                                                                                                                                           |
| `scenes`                                       | both        | [Run local scenes](../mirage/docs/scenes.md) with `list()`, `start(id)` and `stop(id, runId)`. The testing client's `scenes` methods return promises.                                                                          |
| `portal`                                       | Power Pages | The imported portal. A reload replaces it, so do not keep a reference.                                                                                                                                                         |
| `runtime`, `organization`                      | standalone  | The resolved runtime settings, and the organization behind the APIs.                                                                                                                                                           |
| `dataverse`                                    | both        | The local Dataverse API: `origin`, `tlsOrigin`, `authority`, `publicOrigins`, `tenantId`, `organizationId`, `tdsPort` and `requests()`. `null` when it is off.                                                                 |
| `azureEndpoints`                               | both        | The local Azure endpoints with `connectionStrings()`. `null` when they are off.                                                                                                                                                |
| `identityProvider`                             | both        | Status of the local identity provider.                                                                                                                                                                                         |
| `live`                                         | both        | The optional read connection to a portal in your browser. `live.status()` describes it. Power Pages: `live.connect(cdpUrl)` connects to your browser through its loopback debugging address.                                   |
| `time`                                         | both        | The [server time and the dates of records](../mirage/docs/time.md#from-a-test): `status`, `set`, `shift`, `freeze`, `resume`, `advance`, `records`, `undo`, `apply`, `reset`, `onChange`.                                      |
| `trace`                                        | both        | The recorded [traces](design/tracing.md): `query`, `spans`, `tree`, `span`, `ancestry`, `stats`, `export`, `clear`, `settings`, `configure`, `status`, `subscribe`, `flush`.                                                   |
| `signIn(contactId, { roles, browserSession })` | Power Pages | Signs a contact in. Returns `cookieHeader` for the `Cookie` request header and the `identity`; with `browserSession: true` also `setCookie`.                                                                                   |
| `applicationToken(appId, { resource })`        | both        | An access token of a registered application of the local authority ([call as an application](#call-as-a-registered-application)).                                                                                              |
| `applyPreset(name)`                            | Power Pages | Applies a preset and waits for it.                                                                                                                                                                                             |
| `applyDataset(dataset, options)`               | both        | Adds a dataset to the running state, or replaces the data with it ([below](#apply-a-dataset-while-the-simulator-runs)).                                                                                                        |
| `flowRuns({ processId, status })`              | both        | The [cloud flow runs](#read-flow-runs), newest first.                                                                                                                                                                          |
| `pageCoverage()`                               | Power Pages | Which exported pages and web templates the portal has [answered with](#page-coverage-of-a-run) since its start.                                                                                                                |
| `preflight({ scenario, strict })`              | both        | The [preflight report](#preflight) of the running simulator.                                                                                                                                                                   |
| `reload({ settle })`                           | both        | Reads the sources again.                                                                                                                                                                                                       |
| `sourcesSettled({ after })`                    | both        | Resolves when the source watcher has nothing left to apply; with `after`, rejects when the reload failed. See [wait for a source edit](#wait-for-a-source-edit).                                                               |
| `settle({ companions, timeoutMs })`            | both        | Resolves when the queued work has run: asynchronous plug-in steps, web hooks, flows and due jobs. `companions: true` or `{ timeoutMs }` also [waits for local Functions hosts](#wait-for-the-runtime-and-its-functions-hosts). |
| `pendingWork()`                                | both        | Counts what `close()` still waits for.                                                                                                                                                                                         |
| `close()`                                      | both        | Stops listeners, companion services and queued work, and releases the state file. Always call it.                                                                                                                              |
| `selectedPluginBuilds()`                       | both        | The plug-in builds in use. Only with `selectedPluginRoot`.                                                                                                                                                                     |
| `additionalPortals`                            | Power Pages | The simulators of the other portals. Only with the option of the same name.                                                                                                                                                    |

`csrf`, `appsToken`, `portalToken` and `cookieHeader` give access to the runtime. Do not log them.

`store.create(table, data, identity)`, `store.update(table, id, data, identity)` and
`store.upsert(table, key, data, identity)` change rows. The key of `upsert` is a primary key, or a key text as the Web
API writes it in a URL, such as `x_code='K1'`:

- When a row holds the key, `upsert` updates it and returns `created: false`. Otherwise it creates the row and returns
  `created: true`. A row created by an alternate key gets a new primary key, and the key columns that the data does not
  name come from the key. An elastic upsert replaces the row, and the key text wins over the data.
- With `{ ifMatch }`, `upsert` never creates: a missing row answers 404 `NotFound`.
- A key text that is malformed, or that names no active alternate key of the table, answers 400 `InvalidKey`.
- Where the primary key column is a `uniqueidentifier`, a new row needs a GUID. Braces are removed. `upsert` answers
  400 `InvalidQuery` for another key, and `create` answers 400 `InvalidValue` for another value in the data. Rows that
  presets, datasets and state files load are not checked.

### Start a test on a copied state

A state file keeps what somebody did last: it can use the live site, or have table permissions switched off. A test run
states what it needs, whatever the copy says:

```js
const simulator = await createSimulator({
  sourceDir: './portal',
  seedState: './baseline/state.json',
  stateFile: './run-1/state.json',
  localOnly: true,
  enforcePermissions: true,
});
```

- `localOnly` starts with local data and local pages. Live endpoint rules of the state are switched off and stay listed.
  `live.connect()`, live reads and captures, and a later change to a live mode or endpoint are refused with the code
  `LOCAL_ONLY`.
- `enforcePermissions` starts with table permissions enforced. A preset, scenario, dataset, import or configuration change
  that sets `permissionMode: permissive` is refused with the code `PERMISSIONS_ENFORCED`, also the startup preset: the
  start then fails. Answers of `/_sim/api` spell these codes `LocalOnly` and `PermissionsEnforced`, with status 409.
- `localOnly` beside `allowLiveWrites: true` or `liveBridge` is refused with a `TypeError`, and so is either option for a
  runtime without a portal, where it has no effect.
- The choice is written to the state file of the run, not to `seedState`. Both options also cover `additionalPortals`.
- `simulator.store` is below these checks: code that changes `store.state` or calls `store.applyPreset` itself is not
  refused.

### Apply a dataset while the simulator runs

`simulator.applyDataset(dataset, options)` takes the same dataset body that a data pack returns or `generateDataset`
makes, checks it as a start does and saves it as one change:

```js
const { tables } = await simulator.applyDataset({
  mappings: { x_order: { entitySet: 'x_orders', idColumn: 'x_orderid' } },
  tables: { x_order: [{ x_orderid: '11111111-1111-4111-8111-111111111111', x_name: 'Order 1' }] },
});
tables.x_order; // { added: 1, alreadyPresent: 0 }
```

- By default it adds to the state, as an [additive fragment](../mirage/docs/data-packs.md#additive-dataset-fragments) at a
  start does: existing rows stay. `patchRows`, `groupMetadata`, `pack` and `additivePermissions` mean what they mean there.
- With an `id`, the dataset counts as that slice. A state that has the slice already stays as it is, and the answer has
  `applied: false`. As at a start, it also writes the columns that a
  [dataset file](../mirage/docs/data-packs.md#datasets-in-a-file) with the same row does not have.
- `base: 'orders-demo'` in the dataset first adds the missing rows of that preset.
- `replace: true` replaces the data as `applyPreset` does, with the body you pass instead of a named preset. No preset is
  stored. Options that only a merge has are then refused.
- Table definitions in the dataset are in force when the promise resolves: metadata answers show them at once.
- An invalid dataset is refused and changes nothing.

### Read flow runs

`simulator.flowRuns({ processId, status })` and `runtime.flowRuns(…)` of `connectRuntime` list the
[runs of cloud flows](../mirage/docs/operations.md#flow-runs-waits-and-approvals), newest first. Both filters are optional.
Wait for the work first:

```js
await simulator.settle();
const [run] = await simulator.flowRuns({ status: 'Failed' });
assert.equal(run.triggerRow.table, 'x_order');
assert.equal(run.errorCode, 'ActionFailed');
assert.equal(run.failedAction.action, 'Try/Add_line');
```

- A run has its `status`, `triggertype`, `starttime`, `endtime`, `errorCode` and `errorMessage`. `triggerRow` is
  `{ table, id }` of the row that started it, or `null` for a run that no row started.
- `failedAction` names the action that failed the run, or is `null`: its path `action`, `iteration` from the second turn of a
  loop on, `type`, `status`, `code`, the `statusCode` of an answer, and `message` (`null` in a run with secured data).
- `status` is `Running`, `Waiting`, `Succeeded`, `Failed`, `Cancelled` or `TimedOut`. Another one is refused.
- Trigger input and secure outputs are never in the answer.

### Page coverage of a run

`simulator.pageCoverage()` and `runtime.pageCoverage()` compare the pages of the export with those that the portal has
answered with since its start:

```js
const { pages, templates } = simulator.pageCoverage();
const missed = pages.items.filter((page) => page.published && page.opened === 0).map((page) => page.url);
```

- `pages` is `{ total, opened, items }`. Each item has `id`, `name`, `url`, `published` and `opened`, how often the page was
  the answer. `templates` is `{ total, rendered, items }` in the same way, with templates that a page includes.
- What the visitor got counts. A page that a visitor may not read counts as the Access Denied page, and a missing address
  as the Page Not Found page. A `HEAD` request does not count.
- Every request counts, whoever sent it. The counts are in memory and start at zero with the runtime.
- The report of `runAcceptance` has `pageCoverage` for the run alone: `pages: { total, opened, notOpened }` and
  `templates: { total, rendered, notRendered }`. Requests that others send to the same runtime meanwhile count too.
- An opened page is not a tested page. It shows which pages no test has opened.

### Wait for a source edit

With `watch` on, Mirage reloads a changed source a moment after the save: the watcher first waits until the file stops
changing. `simulator.sourcesSettled()` tells when that reload is in force, without a pause in the test:

```js
const { reloads } = await simulator.sourcesSettled();
await fs.writeFile(pageFile, edited);
const { changed } = await simulator.sourcesSettled({ after: reloads });
```

- Without options the promise resolves when no change that the watcher reported waits for its reload, no reload runs
  and none that failed is tried again, as `reloading`, `pendingReload` and `failedReload.retrying` of
  `GET /_sim/api/status` show it on a portal. That is at once when nothing waits.
- The answer is `{ reloads, changed }`: `reloads` counts the reload passes that have ended since the start, and
  `changed` lists the files the watcher had reported for the last of them. A pass that `reload()` asked for counts too.
- The watcher reports a save only after the file has stopped changing, so a call directly after a save can find nothing
  waiting. Pass the `reloads` you read before the edit as `after`: the promise then also waits until a later pass has
  ended.
- With `after` the promise tells how that reload ended. It resolves when the last pass published. When the last pass
  failed, it waits while the watcher tries the reload again (`failedReload.retrying` in the status), and rejects with
  the error of the reload, the one `reload()` throws, once no further attempt is to come: the sources from before the
  edit are then still in force. A later wait with a count from before that failure rejects in the same way until a
  pass publishes.
- Without `after` the call asks about no edit and does not reject for a failed pass: it answers the count once no
  further attempt is to come. The `RELOAD_FAILED` diagnostic and `failedReload` in the status tell about the failure.
- A source file that another program holds, or that its permissions refuse, is looked at again every 30 seconds for as
  long as it stays so, after the first attempts, and `failedReload.retrying` stays `true` meanwhile. With and without
  `after` the promise waits through that: it does not settle while such a file stays held.
- The promise has no time limit. It rejects with the code `HostEnded` when the runtime closes.

## Bind project packs once

```js
import { createMirageContext } from 'paqvilo/mirage';
const mirage = await createMirageContext({ config: './paqvilo.config.yml', site: 'my-site', packs: [] });
const store = new mirage.DataStore();
await store.applyPreset('my-project-preset');
const simulator = await mirage.createSimulator({ initial: mirage.initialState(), port: 0, watch: false });
try {
  /* exercise your local portal */
} finally {
  await simulator.close();
}
```

The context reads catalogue and Mirage-project `dataPacks`, imports the selected metadata, filters packs
against the portal and binds one preset library. It supplies `DataStore`, `createSimulator`,
`initialState`, `applySolutionData`, `migrateScenarioState`, `discoverPacks`, `resolvePreset` and
`activatePackDeniedRoutes`, keeping argument order; runtime options can still be overridden. No adjacent
module is discovered implicitly.

- `config` is a path or file URL. Without `site`, it binds the packs of every catalogue site and Mirage
  project (deduplicated) without importing exports or metadata; pass `sourceDir` to `createSimulator`
  or a portal to `initialState`. With `site`, it imports that site and binds its runtime defaults.
  `env` selects the catalogue environment (over a project's default reference); `repo` works like `--repo`.
- `packs` accepts module paths, file URLs or loaded pack objects, as do `discoverPacks({ packs })` and
  `createSimulator({ packs })`. A loaded object with relative parity plan files needs `parity.directory`
  or must come from `loadPack(module)`. `dataPacks`, `explicit`, `generatedPresets` and `presetLibrary`
  options are translated.
- A pack activates only when `matches({ portal })` accepts the export.
- `importSolutionData()` returns `contentFingerprint` (relocation-stable; see
  [sources and bootstrap](../mirage/docs/bootstrap-and-sources.md)) beside the location-bound
  `fingerprint`. Neither identifies deployed state. It rejects when a root cannot be read;
  `{ allowUnreadableRoots: true }` reports the root in `diagnostics` instead.
- `readSolutionPluginAssemblies(roots)` lists the plug-in assemblies the Solutions register, sorted by name:
  `[{ id, name, version, publicKeyToken, sourceFile, binaryPath }]`. `sourceFile` is the registration file inside the
  Solution and `binaryPath` the exported `FileName`, relative to that Solution. `publicKeyToken` is `null` for an
  unsigned assembly or a registration without its full name. `roots` is a path or a list; no assembly code runs. With
  the default `order: 'explicit'` a later root wins for the same assembly id; `order: 'derived'` uses the Solution
  dependencies.

`createSimulator({ preset, presetMode: 'bootstrap', stateFile })` applies the preset only when the state
file does not exist (default `always`); status and startup JSON report `startupPreset: { name, mode,
applied }`, plus `drift` when the kept state differs from the loaded packs. `refreshDatasets: ['slice-id']` and
`refreshRules: true` replace what differs
([changed packs and kept state](../mirage/docs/data-packs.md#changed-packs-and-kept-state)). `presetConfiguration: 'apply'` also applies the preset's linked configuration (default
`data-only`; CLI `--apply-configuration`). `configurationPresetDiagnostics(pack, { portal, metadata, options })`
returns value-free errors for invalid configuration bodies and links without generating lazy data; put
`configurationPreset` on the descriptor beside `name` and `load`. `platform` works for `initialState`,
`DataStore` and `createSimulator` as in [configuration](configuration.md#settings-table).

`stateFileHolder(file)` resolves to `{ pid: number | null, url: string | null, unknown?: true }` for the Mirage that holds
the state file, or to `null`. `unknown: true` says that a holder can neither be named nor ruled out.
`copyState(from, to, { storageRoots?: string[] })` resolves to nothing once the closed state `from` and everything that
belongs to it is at `to`; `createSimulator({ seedState: from, stateFile })` does the same when `stateFile` does not
exist. Both reject a file that is no state with `StateFileInvalid` (400) before they create anything
([copy a state](../mirage/docs/state-storage.md#copy-a-state)).

## Connect to a running local runtime

```js
import { connectRuntime } from 'paqvilo/mirage/testing';
const sim = await connectRuntime({ config: './paqvilo.config.yml', site: 'my-site' });
const headers = await sim.signIn(null, { configuredPersona: true });
const response = await fetch(`${sim.origin}/`, { headers });
// Playwright: await sim.signIn(context, { contactId: 'synthetic-id' });
await sim.signOut();
```

`connectRuntime` also takes `{ origin: 'http://127.0.0.1:8787' }`. It finds a running runtime that a `paqvilo mirage`
command started for the site (including dynamic ports), else the configured port; an in-process `createSimulator` is not
recorded there, so pass its `url` as `origin`. It checks its source folder, confines every origin to loopback, and
never starts or stops a runtime. When something other than a Mirage runtime answers there (another server on the port,
a portal), it fails with `code` `RuntimeNotMirage`, naming what answered. Writes send CSRF automatically: the token is
read at connection, and again only after a 403 from a runtime that was restarted at the same origin. `timeoutMs`
(default 30000; 0 = none) bounds each admin call and is inherited by `createSession` when it is 0–300000.

| Group         | Methods                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime       | `status()`, `identity()` ([which Mirage](../mirage/docs/runtime-identity.md): instance, name, version, sources' branch), `state({ summary })`, `records(table, query)` (administrative read; test permissions through portal routes), `liveConnect(cdp)`, `liveDisconnect()`, `captureShell(path)`, `witness({ tables })` ([verification witness](../mirage/docs/sim-administration.md#verification-witness))                                                          |
| Identity      | `signIn(contextOrNull, { contactId, roles, configuredPersona })` (fetch: cookie header; Playwright: context cookies), `signOut(contextOrNull)`, `createSession(options)`                                                                                                                                                                                                                                                                                               |
| Configuration | `platformSettings()`, `setPlatformSettings(overrides)`, `resetPlatformSetting(key)`, `siteSettings()`, `setSiteSetting(name, value)`, `resetSiteSetting(name)`, `setSnippet(name, value)`, `resetSnippet(name)`, `experiments(id?)`, `saveExperiment(preset)`, `applyExperiment(id)`, `deleteExperiment(id)`, `operations()`, `setOperation(key, patch)`, `setOperations(map, { uploadedAssemblies })`, `plugins()`, `setPluginRules(rules)`, `transportDiagnostics()` |
| Evidence      | `audit(filters)`, `exportAudit(filters)`, `diagnostics(filters)`, `logs(filters)`, `flowRuns({ processId, status })` ([flow runs](#read-flow-runs)), `pageCoverage()` ([page coverage](#page-coverage-of-a-run)), `exportBundle(filters)`, `trace.*`                                                                                                                                                                                                                   |

Configuration values follow [configuration experiments](../mirage/docs/configuration-experiments.md);
site and snippet values are strings, `null` removes the effective entry and a reset restores the source.
Overrides affect every visitor of the runtime, so change them between matrix runs or use separate
runtimes. Configuration assignments and resets retry once when the fetch cause chain contains
`ECONNRESET` (snippet/site assignment rereads first, so a lost response reuses the committed entry);
`transportDiagnostics()` returns the last 32 `RUNTIME_CONFIGURATION_RETRY` records without identifiers or
values. Preset application, experiment creation, refresh, record writes and submissions are never replayed.

`operations()` lists the [backend operations](../mirage/docs/operations.md): plug-in steps, cloud flows and server logic,
each with its `key` and `mode`. `setOperation(key, { mode: 'placeholder' })` replaces the override of one and `null` resets
it. `setOperations(map, { uploadedAssemblies: 'placeholder' })` changes several at once: `map` (or `null`) has an override
or `null` per key, and `uploadedAssemblies` (`clr`, `placeholder`, `default`) covers every step that runs an uploaded
assembly. Both answer the receipt of
[`PATCH /_sim/api/operations`](../mirage/docs/operations.md#change-several-operations-at-once).

`plugins()` lists the declarative plug-in rules of the runtime. `setPluginRules({ ruleA: false })` switches the
named rules together and answers `{ batchId }`; it is not repeated after a lost connection.

Evidence reads return sanitized data without headers or row bodies:

- A visitor's `json()` returns `traceId` (the `X-Trace-Id` header, `null` while tracing is off) and `auditId`
  (`X-Sim-Trace-Id`). `trace.tree(traceId)` reads its spans and `audit({ traceId })` its audit entries;
  `audit({ correlationId: auditId })` lists its nested requests.
  `audit`/`exportAudit({ traceId })` take one id, a comma list or an array of at most 200;
  `diagnostics({ traceId })` narrows findings and the portal request ring.
- Filters: `visitorId`, `sessionKey` (`contact:<id>`, `visitor:<id>`; both accept a hexadecimal prefix of
  at least 8 characters), `contactId`, `afterSequence` (exclusive), `throughSequence` (inclusive), kind,
  path, entity, method, status and outcome. Capture `latestSequence` as the upper bound for stable paging;
  `oldestSequence` and `dropped` disclose retention loss. Sequences mark request starts.
- `logs({ since, before, limit, type, traceId })` reads `GET /_sim/api/logs` (`mirage.logs.retain` lines):
  `{ items, latestSequence, oldestSequence, retained, dropped, retain, more }`, oldest first, after the
  exclusive `since`, before the exclusive `before`, or else the newest `limit` (default 500); `type` is one or more of `startup`,
  `request`, `liquid`, `data`, `plugin`, `diagnostic`, `reload`; another `type` is refused with `status: 400`,
  `code` `InvalidLogFilter` and `parameter: 'type'`.
- `exportBundle(filters)` returns the [activity bundle](../mirage/docs/tracing.md#activity-bundle)
  documents in order, each with `kind` (`bundle`, `activity` or `otlp`, `audit`, `log`, `finding`,
  `evidence`, `end`); it takes the trace filters, `traces: 'ndjson' | 'otlp'` and `limit`.
- `trace` has `query`, `spans`, `tree(traceId)`, `span(spanId)`, `ancestry(spanId)`, `stats`, `export`,
  `settings`, `status`, `configure(partial)`, `clear`, `flush` and
  `subscribe(listener, { signal, events, traceId })`. Filters are plain objects (`recordId` matches every
  span that acted on a row; `result`, `auditId`, `hasErrors`, and `traceId` as a full id or a prefix of at least 8
  hexadecimal characters); `sort`, `order`, `format` and `limit` (1–2000) pass through. `tree`/`span` return `null`
  and `ancestry` `[]` for an id no longer retained. `flush()` resolves once persisted lines and live frames are handed
  off. `subscribe` returns `unsubscribe()` with a `closed` promise. Errors: `status: 400` with `code`
  `InvalidTraceFilter` (with the refused `parameter`, such as `limit` or `traceId`) or `InvalidTraceSettings`;
  `RuntimeUnreachable`, `RuntimeTimeout` and `RuntimeConnectionLost` keep the fetch error as `cause`. The in-process `simulator.trace`
  has synchronous reads, `flush()` as a promise and `subscribe(listener, { payloads, events, traceId })`.
  Its `export()` returns all matching trace trees by default and accepts an explicit `limit` of 1–2000.
  The HTTP client defaults to 200 traces and also supports choosing an export format.
  Instrumentation (`start`, `run`, `wrap`, `link`, …) stays on the organization store
  ([store contract](design/tracing.md#store-contract)). See [request tracing](../mirage/docs/tracing.md#api).

## Administration addresses and tokens

The `createSimulator` handle exposes fields fixed for the runtime's life:

| Field                     | Power Pages host                                                                                            | Standalone host                   |
| ------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `url`                     | Portal origin                                                                                               | Origin (also `origin`, `port`)    |
| `adminOrigin`, `adminUrl` | Administration origin on its own ephemeral port; `adminUrl` ends in `/__sim/` (same page as `/_sim/`)       | Same; `adminUrl` ends in `/_sim/` |
| `setupUrl`                | `/_setup/` on the administration origin                                                                     | Same                              |
| `appsOrigin`, `appsUrl`   | Apps origin on its own ephemeral port, and its root                                                         | Absent                            |
| `csrf`                    | Administration token, sent as `x-sim-csrf`; also in `state()` and status                                    | Same                              |
| `portalToken`             | The `__RequestVerificationToken` value for programmatic portal requests                                     | Absent                            |
| `appsToken`               | Token the apps pages send                                                                                   | Equals the main page token        |
| `instance`, `identity()`  | This run's id, name, start, host and container; the [identity document](../mirage/docs/runtime-identity.md) | Same                              |

A client that sends neither `Sec-Fetch-Site` nor `Origin` (Node `fetch`, `connectRuntime`) uses `/_sim/api`
on the portal origin with `csrf`; browsers use the separate origins
([administration origin](../mirage/docs/sim-administration.md#administration-origin)).

## Test many visitors concurrently

```js
import { connectRuntime, runSessionMatrix } from 'paqvilo/mirage/testing';
const runtime = await connectRuntime({ origin: 'http://127.0.0.1:8787' });
const visitors = await Promise.all(contactIds.map((contactId) => runtime.createSession({ id: contactId, contactId })));
try {
  const report = await runSessionMatrix({
    sessions: visitors,
    concurrency: 10,
    cases: [
      {
        id: 'visible-records',
        run: async (visitor, { signal }) => visitor.json('/_api/widgets?$select=widgetid', { signal }),
      },
    ],
  });
  // Check actual statuses and rows in report.results before qualifying access.
} finally {
  visitors.forEach((visitor) => visitor.close());
}
```

`createPortalSession({ origin, contactId?, roles?, id?, timeoutMs?, signal? })` and
`runtime.createSession(options)` give each visitor its own cookie jar on the same runtime; omit
`contactId` for an anonymous visitor (membership roles are the default). `timeoutMs` (0–300000, default
30000; 0 = none) bounds each request. Methods: `session()`, `signIn(contactId, { roles })`, `signOut()`,
`setRoles(rolesOrNull)`, `request(path, fetchOptions)`, `json(path, { method, body, headers, signal })`
(returns `{ status, traceId, auditId, body }`; an answer that is not JSON is an error with the code
`PortalResponseNotJson` that names the path, status and content type), `witness({ tables })` and `close()`. Web API writes get the verification header
automatically; identity changes and `close()` refuse while the visitor has pending requests. Requests are
confined to portal paths on loopback, cannot override identity headers and refuse live runtime execution.
Session descriptions omit cookie values.

`connectRuntime` and the session helpers, later calls of an open session included, name a transport
failure with the runtime origin and keep the original error as `cause`: `RuntimeUnreachable` (nothing
accepts the connection), `RuntimeTimeout` (the client deadline passed; the error's `name` stays
`TimeoutError`) and `RuntimeConnectionLost` (the runtime closed the connection before the response
completed). An abort by your own `signal` stays your error. Reading the body of a response that
`request()` returns is named the same way, also through `body`, `bytes()` or a `clone()`.

`runSessionMatrix({ sessions, cases, concurrency, signal, onResult, failFast, maxCells })` runs every
visitor × case cell once. Each case has a unique `id` and `run(visitor, { signal, index, sessionId, caseId })`;
cases run in declared order per visitor, one at a time per visitor. `concurrency` defaults to 10 (at most
64), `maxCells` to 1,000,000. The report keeps case order, durations, values or safe error codes,
completed/failed/cancelled/unstarted counts, peak concurrency, throughput and p50/p95/max latency.
Cancellation drains started work without retries; `onResult` calls are serialized. Visitors share one
data store: use distinct write fixtures, or separate runtimes for independent configuration. A local pass
is not platform parity evidence.

## Resolve editor paths

`await resolveCatalogue({ config }, processEnv)` returns `sourceRoot`, each site's `sourceDir`, effective
Solution roots, Mirage port and state file, and provenance; `paqvilo lense list --json` shows the same
under `resolved`. The demo project's `node editor-workspace.mjs` (`examples/project`) builds
`portal.code-workspace` from it. Worktree setup: [configuration](configuration.md#personal-settings-and-worktrees).

## Reference comparison

`compareReferenceContracts({ localUrl, origin, cdpUrl, contracts, outputDir })` compares explicit read
contracts with the connected reference browser. Local reads use a temporary, cookie-isolated anonymous
visitor (the runtime's session controls are required) that never follows portal redirects. Alternatives,
mutually exclusive:

- `localSession`: a caller-owned `createPortalSession()` visitor at exactly `localUrl`.
- `localVisitor: { contactId, roles? }`: a temporary signed-in visitor; omitted `roles` uses the contact's
  memberships, `roles: []` is an empty override (CLI: `--local-contact ID`, repeatable `--local-role NAME`).
- `localVisitor: { configuredPersona: true }`: the configured contact, failing when none is configured
  (CLI: `--local-configured-persona`).

Nothing changes the runtime's or the reference browser's identity; reports hold only a local identity
fingerprint and sign-in status, and a changed visitor identity fails the comparison. Contract IDs are
unique strings of 1–160 characters; `statusOnly` and `unordered` must be booleans; `collection` and
`fields` match own JSON properties only.

## Acceptance runners

- A `runAcceptance` flow takes `name`, `mode` (`local` or `live`), `steps` and `allowedHttpStatuses`. The keys of a step depend on its `action`; `description`, `timeout`, `mutation` and
  `frame` go with every action. A key the action does not read, an empty check or a locator with two ways to find
  its element is refused before a browser starts, with the flow, the step and the closest known key: a misspelt check
  would otherwise pass without checking anything. Keep notes in `description`. Entries of `expectedConsole` and
  `expectedPageErrors` are checked the same way. An element is found by one of `selector`, `role` (with `name`),
  `label` or `text`; `exact: false` widens the last three.

  | Action                                   | Keys (optional ones in parentheses)                                                                    |
  | ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
  | `navigate`                               | `path`, (`status`, default 200; `waitUntil`: `load` or `domcontentloaded`)                             |
  | `url`                                    | `path`, (`queryName` with `value`; `waitUntil`)                                                        |
  | `load`, `settle`                         | none                                                                                                   |
  | `click`                                  | an element                                                                                             |
  | `reveal`                                 | `selector`, `trigger` (an object that finds the control to click)                                      |
  | `fill`, `type`, `select`                 | an element, `value`                                                                                    |
  | `check`                                  | an element, (`checked`, default `true`)                                                                |
  | `visible`                                | an element, (`visible`, default `true`)                                                                |
  | `text`                                   | an element, `value`; no `value` is needed when `text`, `label` or `role` with `name` finds the element |
  | `value`                                  | an element, `value`, (`contains: true` for a part of it)                                               |
  | `richtext`, `richtextText`               | `field`, `value`, (`mode`: the rendered editor's is used)                                              |
  | `record`, `waitRecord`, `rememberRecord` | `entity`, (`fields`, `contains`, `lookups`, `empty`, `count`, default 1; `variable`, `idColumn`)       |
  | `identity`                               | (`contactId`, `roles`, `waitUntil`)                                                                    |
  | `preset`                                 | `id`                                                                                                   |
  | `screenshot`                             | (`name`)                                                                                               |

- A successful `richtext` step reports `richTextMode` as `page`, `native` or `adapter` according to the editor it used.
- A `record`, `waitRecord` or `rememberRecord` step finds the rows that meet all of these:
  - `fields` compares the stored value as JSON text. `null` matches a stored `null` only, and a lookup must have the same
    keys in the same order. Use the two keys below for these cases.
  - `contains` finds a part of a text.
  - `lookups` compares the row a lookup refers to: its ID, or `{ id, logical_name }` to check the table too. Capitals,
    the order of the keys and other keys, such as a name, do not matter. `null` matches an empty lookup.
  - `empty` lists columns that are `null` or absent.

  ```js
  const step = {
    action: 'waitRecord',
    entity: 'x_order',
    fields: { x_name: 'Order 7' },
    lookups: { x_customer: { id: '33333333-3333-4333-8333-333333333333', logical_name: 'contact' } },
    empty: ['x_closedon'],
  };
  ```

- A project runner can use `waitForRecords(readRows, query)` from `paqvilo/mirage/acceptance` with the same `entity`,
  `fields`, `contains`, `lookups`, `empty` and exact `count` (default 1). Return all rows of that table from
  `readRows(entity, signal)`, synchronously or as a promise. For an attached runtime, read every page and pass the
  abort signal to requests so an unfinished read can stop at the deadline. The first read starts immediately.
  Subsequent reads wait `pollMs` (default 100). The promise returns the matching rows or rejects on a read error
  or after `timeoutMs` (default 15000, including reads). Both durations take integer milliseconds from 1 to 2147483647.
  This observes a specific result without advancing the simulator clock or waiting for unrelated work.

  ```js
  const [order] = await waitForRecords((entity) => simulator.store.snapshot({ tables: [entity] }).tables[entity], {
    entity: 'x_order',
    fields: { x_orderid: orderId, x_ready: true },
    timeoutMs: 30000,
  });
  ```

- A flow that fails while its portal requests are still open, such as a `settle` step at its limit, names them in
  `pendingRequests` and says [what the runtime knows of them](#what-an-open-request-waits-for) in `runtimeRequests` and `error`.
- `result.pageCoverage` tells which exported pages the run opened: see [page coverage](#page-coverage-of-a-run).
- A window that a local flow opens is watched like the page itself: its page errors, console errors and failed
  requests fail the flow, which waits for the window to settle and closes it at the end. The flow lists these windows
  in `openedPages` (and `openedPageErrors`). A window sent to another host is listed with its refused documents and
  does not fail the flow.
- A link that the browser saves as a file is no failed request, in the page or in a new window: the page lists it in
  `downloads`. Each download explains the one request that it saved. Another request of the same address that was given up
  still fails. `observeContext` does the same. The list of downloads that Microsoft Edge then opens by itself is
  not reported.
- `runAcceptance({ browser })` runs the local flows in a Chromium browser of Playwright that you launched
  (`chromium.launch()`, any channel) instead of launching one for the run, so several runs can share one browser.
  You close the browser. Each run opens a context of its own in it and closes that context at the end, also when
  the run fails: cookies, storage, cache, permissions, HTTP credentials and downloads are those of that context
  and end with it, service workers are blocked in it, and its requests to other hosts than loopback go to the
  run's refusing proxy exactly as in a launched browser. `channel` selects the browser of a launch and is refused
  together with `browser`. The browser itself is yours: its build, its switches and its own requests (the run's
  launch passes `--disable-background-networking`, `--disable-component-update` and `--disable-sync` and sends
  the whole browser through the refusing proxy), its other contexts, and its process, which a run does not end.
- `runAcceptance({ timeout })` (default 15000 ms) is each step's action deadline; a step's own positive
  `timeout`, larger than `navigationCommitReserveMs`, replaces it for that step.
- `runAcceptance({ expectedConsole })` lists console messages the reference site also logs, each
  `{ message, evidence, id? }`: the exact console text (origin included) and the evidence that shows it. A
  matching message is recorded in the flow's `expectedConsole` instead of `unexpectedConsoleErrors`; the
  run reports `expectedConsole` with match counts and fails when an entry matched nothing
  (`unmatchedExpectedConsole`). Missing text or evidence and duplicate messages are rejected.
- `runAcceptance({ expectedPageErrors })` lists uncaught page errors the run expects, each
  `{ message, script | sourceFile, page, evidence, flow?, id? }`: the exact error message; the served
  path of the script in the error's top stack frame (`script`), or, when the runtime labels that script
  with its exported source file (a `file:` sourceURL), a relative path the file ends with
  (`sourceFile`); the path of the top-level page; and the evidence for the expectation. `flow` limits
  an entry to the flow of that name. `pageErrorDetails` record `page`, `script` and `scriptFile`. A match is recorded in the flow's
  `expectedPageErrors` and left out of `unexpectedPageErrors` (`pageErrors` keeps every error); the run
  reports match counts and fails when an entry matched nothing (`unmatchedExpectedPageErrors`).
- An entry of `expectedConsole` or `expectedPageErrors` can have a `sourceGuard`: the defect in the portal sources
  that causes the message. The entry applies only while the defect is there; see
  [Allowances that end with their defect](#allowances-that-end-with-their-defect).
- `runAcceptance({ corrections: 'none' })` refuses a runtime that applies other
  [local corrections](../mirage/docs/corrections.md): `all`, `faithful` or `none`. The report has `corrections`: the switch
  value of the runtime, the number of configured entries and the ids that applied.
- `runAcceptance({ navigationCommitReserveMs })` reserves part of the triggering action for
  document/redirect commits. Without it, the reserve is at least 3 s or half the remaining time when that
  is shorter, and at most half the remaining time (15 s → 7.5 s, 4 s → 2 s); an earlier response-header
  timing for the same method and exact URL can raise it to that chain's duration plus 1 s.
  `navigationWaits` records `commitReserveMs`, `commitReservePolicy` (`bounded-write-fallback`,
  `comparable-navigation-chain`, `explicit`), `comparableNavigationMs`, `writeHoldAllowanceMs` and
  `actionRemainingMs`. Redirect hops share one write-wait budget: on a later hop, `writeHoldAllowanceMs` is
  what is left of that shared hold when the hop is paused (0 once it has ended), not a new budget of the
  step that is running then.
- `verifyParity({ timeout, readinessTimeout })`: page loads default to 30000 ms; selector, font and
  network-idle readiness default to the smaller of `timeout` and 5000 ms.
- Owned loopback `/__sim/events` and `/__sim/frame-ready/<uuid>` requests stay in network observations
  but do not hold settling or count as failures; use `simulatorBackgroundRequest(urlOrPath, origin)` for
  the same rule in project listeners.
- Abandoned requests go to `navigationCancelledRequests` (key, method, sanitized URL, reason, time).
  Detached frames and committed document replacements release their pending work; fragment and History
  API changes and a 204/205 document response (listed under `noContentNavigations`) keep the document.
  A page that redirects while it loads (`location.replace`) leaves its unfinished scripts behind: Chromium
  gives up the script that the parser waits for when the navigation starts and the others when the new
  document commits. Both are listed here once that navigation has replaced the document; when the page
  keeps its document, they fail the page.
  A cancelled write records browser lifecycle, not whether the server saved it.
- A local read-only quick-view document that reports `net::ERR_ABORTED` can be reconciled when the
  installed compatibility script's bound startup refresh commits and completes a successful GET in
  the same child frame for the same entity, record, form and control. If the original document has
  already committed, its abort must coincide with the successor's commit after the refresh starts.
  `quickViewReplacements` records both request and loader IDs and the script digest. `failedRequests`
  and the browser network file retain the original observations.
- A page script that moves the iframe of a quick view to another place of the page makes the browser load
  the same address again in a new frame. A load that the move gave up is accepted when that address then
  completes with HTTP 200 in the frame that took its place, below the same parent. The proof has the
  classification `page-quick-view-moved`; it needs no option. One new frame proves one removed frame: when a script removes
  two iframes of the same address together and adds only one, neither load is accepted.
- A page script that removes the iframe of a quick view while it loads, with nothing in its place, makes the browser give
  the load up. This needs no option either: the hosted page does the same (recorded 2027-01-01 on a hosted Bootstrap 3
  site, standard data model). The flow passes and lists the load in `quickViewRemovals`, with the classification
  `page-quick-view-removed`, the record, form, control, frame and request, and `removal` with the time. Loads that the
  script gave up before, by moving the iframe or loading the address again, and the load that the compatibility script's
  startup refresh replaced before the removal, are listed there too, each with its own proof and classification. To require that no quick view is removed, assert that `quickViewRemovals` is absent from the flow,
  or empty in a report of `observeContext`.
  These still fail: a load that failed with an error status or a network error, a frame that was emptied or sent to
  another address before it was removed, another frame that shows the same control, a frame that changed its process, and
  a page that is left. Known limit: a script that calls `window.stop()` in the frame and removes the iframe within
  250 ms looks the same to the browser's reports as a removal, and passes.
- A page script that loads the address of a quick view again in the same frame (`frame.src = frame.src`,
  `location.reload()`) makes the browser give up the load that is still open. That load is accepted, without an
  option, when the next document the frame asked for is the same address with the same query string and completes
  with HTTP 200. The proof has the classification `page-quick-view-loaded-again`. A frame that was emptied in between, a
  failed second load and a load that ended at another time still fail; another address in between is judged as a change
  of address (below).
- A script can do both, several times, and the compatibility script's startup refresh can replace the last of these
  loads before it completes. Each given-up load then has its own proof, and every proof names the load that completed.
  When that is the refresh, the proof needs everything the refresh itself has to prove and records the script digest.
  Only the refresh may have another query string: it leaves out `isprofilepage` and `lang`, and its
  `entityprimarykeyname` may be empty.
- A page script that gives a quick-view frame another address while the frame still loads, directly or through the
  lookup, makes the browser give that load up. This needs no option: the hosted page does the same (recorded 2027-01-01
  on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site). The abort is accepted only when the load had
  no answer or an HTTP 200 whose document was still arriving (which of the two is a matter of timing), the same frame stayed, and the last address set for it, a quick view of the same form path and `controlid`,
  completed with HTTP 200; the record may differ, several changes in a row are allowed, no other load of the frame
  may fail and a frame that was emptied in between still fails. Each given-up load is listed in `quickViewReplacements` with the classification `page-quick-view-reloaded`
  and the record that was shown in the end; assert that the list is absent when your page must not do this.

### What an open request waits for

A wait that ends at its limit with portal requests still open reports what a local portal runtime knows of them, as
data and in the text of its error, if it has one: `runtimeRequests` of a failed flow of `runAcceptance` and of `settle()` of `observeContext`, and
`requests` of the `SettleTimeout` error of `simulator.settle()`. `GET /_sim/api/requests` answers the same at any time.

```json
{
  "open": [
    {
      "method": "PATCH",
      "path": "/_api/x_orders(33333333-3333-4333-8333-333333333333)",
      "ageMs": 15012,
      "handler": "running",
      "waitsFor": ["the lock of a row of x_order"]
    }
  ],
  "finished": [{ "method": "GET", "path": "/orders", "status": 200, "durationMs": 84 }]
}
```

- `open` are the requests without a complete answer, the oldest first. `handler` is `not started`, `running`, or `ended` when
  the work is done and only the rest of the answer is missing.
- `waitsFor` names a lock or a queue, and the plug-in step, flow, connector or call to another service, such as a Functions
  host, that runs for the request. Steps, flows and calls come from the [traces](design/tracing.md): with `trace.level: off`
  they are missing. An empty list means that the runtime itself works on the request, or that it does not know.
- `finished` are the last five finished requests.
- A request that the browser lists as open and `open` lacks has not reached the runtime, or has been answered.
- Query strings and bodies are never part of it. Only requests of the portal are listed, not those of `/_sim/`.
- When the runtime gives no answer at all, `runtimeRequests.error` of the flow says so: then it is stopped or its thread is
  blocked.

### Observe your own Playwright context

`observeContext(context, options)` applies the pass rules of `runAcceptance` to a Playwright script of
your own. It observes every page of a Chromium context, also pages that open later, and drives none.

```js
const observation = await observeContext(context, {
  origin: runtime.origin,
  busySelectors: ['.loading-indicator'],
  expectedConsole: [{ message: 'Sample widget: no data', evidence: 'The reference site logs it too.' }],
});
try {
  await page.goto(runtime.origin + '/orders');
  await page.getByRole('button', { name: 'Refresh' }).click();
  const { settled, pendingRequests, busy } = await observation.settle({ timeout: 20_000 });
  assert.ok(settled, JSON.stringify({ pendingRequests, busy }));
} finally {
  await observation.close();
}
const report = await observation.result();
assert.ok(report.passed, JSON.stringify(report, null, 2));
```

**Close first, then read the final report.** `close()` resolves without a verdict. Ending the observation can find
failures of its own, and only a `result()` that you call after `close()` holds them. A report that you read earlier tells
what was known then: use it to diagnose, not to pass a run. Call `settle()` before `close()`, since work that a page starts while
the observation ends may not be judged. Check `passed` itself: an empty list of errors is no pass, since perhaps no page was observed.

- `origin` (required) is the portal. `expectedConsole`, `expectedPageErrors` and `sourceRoots`
  mean what they do for `runAcceptance` (an expected page error has no `flow` here), and
  `allowedHttpStatuses` lists HTTP error statuses that do not fail the report, as in a flow. A missing
  script or stylesheet of the page still fails it with `failedRequests`, because Chromium aborts it after
  such a response. `busySelectors` lists elements that must not be visible in any frame when the page is
  ready.
- Attach it before you open the first page. A page that is open already is observed from then on. After
  you open a page, `await observation.ready()` before you drive it: a request that is abandoned before
  the observation is attached has no browser evidence and counts as failed. `ready()` rejects when a page
  has not answered after 15 seconds.
- `settle({ timeout })` (default 15000 ms) waits until no request is open and no busy element is visible.
  It does not throw at the limit: it returns `{ settled, waitedMs, pendingRequests, busy }`, and with open requests to a
  local runtime also [`runtimeRequests`](#what-an-open-request-waits-for). A page that
  answers nothing, because its script never ends, is not settled. The limit holds for the whole call, also for what it asks
  the runtime and the pages. `timeout: 0` takes one reading without waiting; a page gets a second to answer it.
- `result()` returns `{ passed, origin, failures, pages, busy, observationErrors }` and, with expected
  entries, their match counts and `unmatchedExpectedConsole` or `unmatchedExpectedPageErrors`. It can be
  called again. It waits at most 15 seconds, for all pages and the runtime together. Each entry of `pages` holds the raw lists, the `unexpected…` lists that failed it, and the
  explained ones, such as `supersededReads` and `navigationCancelledRequests`. An uncaught error, a
  `console.error`, a failed request or response, an open request, a visible busy element, an expected
  entry nothing matched, a page that crashed (`crashed`) and a page or new window that could not be observed
  each fail the report, and so does a report without any page (`pages`). A page that never left `about:blank` is listed, but
  it does not count as one.
- `close()` removes the listeners, page scripts and browser sessions, and leaves the context open. A later
  `result()` returns the final report. It ends also when nothing answers: the final report and the cleanup have 15 seconds
  together. A page that did not answer, and one from which something could not be removed, fails the final report
  with an entry in `observationErrors` that names it. A page that crashes meanwhile fails it with `crashed`. `close()`
  rejects only when the final report cannot be made, and `result()` then rejects with the same error.
- URLs and messages are redacted as in an acceptance report. Cookies, headers and request bodies are never
  recorded. To explain an abandoned read, the observation asks a loopback runtime for its request audit and
  for the visitor the context's cookies belong to; for any other origin it asks nothing, and reports show
  only the names of query parameters.
- Do not add `context.route()` or `page.route()` to block other hosts. Playwright then holds every matching request
  until your script answers it, and a page that sends a synchronous `XMLHttpRequest`, as many exported portal scripts do,
  can stand still in that wait. Start the runtime with
  [`contentPolicyDefaults: { confinePortalPages: true }`](../mirage/docs/content-security-policy.md) instead: the browser
  itself then refuses other hosts, and nothing waits.
- It does not block requests to other hosts, does not recognise a sign-in page and does not check steps:
  your script does that. Service workers are not observed.

#### Classify the failures of your own recorder

A script that records the requests of its pages itself passes the observation to `classifyNavigationObservations`.
Without it, a quick view load that the platform or your page gave up cannot be explained and stays in
`unexpectedFailedRequests`: only the browser evidence of the observation proves what took its place.

```js
const observation = await observeContext(context, { origin: runtime.origin });
const report = { origin: runtime.origin, failedRequests: [], failedResponses: [], consoleErrors: [], calls: [] };
context.on('requestfailed', (request) =>
  report.failedRequests.push({ method: request.method(), url: request.url(), error: request.failure()?.errorText }),
);
const page = await context.newPage();
await observation.ready();
await page.goto(runtime.origin + '/orders/edit?id=' + orderId);
await observation.settle();
await observation.close();
const classified = classifyNavigationObservations(report, [], await observation.result());
assert.deepEqual(classified.unexpectedFailedRequests, []);
```

The proven loads are in `quickViewReplacements` and `quickViewRemovals`, with the classifications of an acceptance
result and the `failureIndex` of the failure each explains. One proof explains one failure with exactly the same address.

### Allowances that end with their defect

An expected console message or page error often comes from a defect of the exported sources. Name the defect in
`sourceGuard`, and give the source folders in `sourceRoots`:

```js
const result = await runAcceptance({
  // …
  sourceRoots: ['portal'],
  strict: true,
  expectedConsole: [
    {
      id: 'legacy-widget',
      message: legacyWidgetRefusal,
      evidence: 'The reference site logs the same refusal',
      sourceGuard: { file: 'web-templates/header/Header.webtemplate.source.html', contains: '/legacy/widget.js' },
    },
  ],
});
```

- A guard has `file` and either `contains` or `notContains`, a text or a regular expression. `notContains` names a
  repair that is still missing. A list in `file` means: one of these files has the defect. A list of guards means: all of them hold.
- Once a guard no longer holds, also because the file is gone, the entry does not apply: its message fails the run again,
  and the entry is not reported as unmatched. `allowancesNoLongerNeeded` lists it with `id`, `list`, `reason` and
  `message` ("Allowance no longer needed: …"). The run fails for it only with `strict: true`.
- `file` is relative to a source folder, with `/`. A path that leaves the folder, also through a link, is refused.
  Line ends do not matter. The sources are read once, before the browser starts.
- `observeContext` takes the same entries, `sourceRoots` and `strict`, and reads the sources when it attaches.
- When a [local correction](../mirage/docs/corrections.md) repairs the defect, the source still has it. Name the correction in
  `correctedBy: 'report-title-quotes'`: the entry applies only while that correction does not. `allowancesCorrected` lists
  what was left out, each with `id`, `list` and `correctedBy`. The hosted site has no local corrections, so for a `live` flow,
  and for `observeContext` with a hosted `origin`, the entry always applies: an error that the hosted page no longer
  shows is reported as unmatched.

### Check a native network baseline

`validateNativeNetworkBaseline({ report, portal, localOrigin })` checks a recorded observation of a font request that also
fails on the hosted site, and `classifyNativeNetworkFailures(failures, validation)` then separates that failure from the
others. Pass the address of the running runtime and the imported export:

```js
import { classifyNativeNetworkFailures, validateNativeNetworkBaseline } from 'paqvilo/mirage/acceptance';
import { importPortal } from 'paqvilo/mirage/fixtures';
const validation = await validateNativeNetworkBaseline({
  report: JSON.parse(await fs.readFile('./evidence/native-font.json', 'utf8')),
  portal: await importPortal('./portal'),
  localOrigin: runtime.origin,
});
const { unexpectedFailures } = await classifyNativeNetworkFailures(failures, validation);
```

The check reads the captured files that this runtime serves now. `localOrigin` must be a loopback address where a runtime
answers, else the validation has the diagnostic `NATIVE_BASELINE_RUNTIME`. With `cache`, an `AssetCache`, it reads that
cache instead and needs `activeConfigurations`.

### Guards and stages for your own runner

- `assertLocalRuntime(state, origin)` throws unless `state`, the body of `GET /__sim/api/state`, has local
  `mode` and `pageMode` and no live endpoint, and `origin` is a loopback address. `runAcceptance` makes the
  same check before every step of a local flow; repeat it in a long run, since the state can change.
- `await assertReportOutput(file, { sourceRoots, inputFiles })` rejects a report file or folder that is
  inside a source folder, leads into one through a link, or is one of the input files. The path need not
  exist yet. Call it before you write.
- `await runBoundedStage({ command, args, timeoutMs })` runs a program without a shell and waits at most
  `timeoutMs`. It returns `{ ok, exitCode, signal, timedOut, durationMs }`; `ok` is true only for exit code
  0 within the limit. At the limit it ends the program and every process it started, browsers included.

```js
const stage = await runBoundedStage({
  command: process.execPath,
  args: ['--test', 'test-browser/orders.test.mjs'],
  timeoutMs: 10 * 60_000,
  outputFile: '.paqvilo/evidence/orders.log',
});
if (!stage.ok) process.exitCode = 1;
```

`cwd` and `env` default to those of the runner. `outputFile` appends the output of the program to a file;
without it the output goes to the terminal. The program gets no standard input. `signal` (an `AbortSignal`)
ends the stage early: the call then rejects with the reason of the signal, after the processes have ended.
Ctrl+C on the runner ends the stage too. On macOS and Linux the processes first get `SIGTERM` and, after
`graceMs` (default 5000 ms), `SIGKILL`; Windows ends them at once. A runner that is killed takes the program
and its process group with it, within about three seconds. The exception is a runner whose output goes to a
Windows terminal and that another program kills, for example the Task Manager: Windows then ends the program,
but processes that the program started can stay. The call rejects when the program cannot start or a process
cannot be ended. A process that a program leaves running after it ended by itself within the limit is not
touched.

### Sweeping every page from a program

`await renderSweep(options)` requests every exported page from a private local runtime, as
[`paqvilo mirage render-sweep`](../mirage/docs/liquid-parity.md#render-sweep-cases-and-baseline) does, and resolves
with the report that `--json` prints. `ok` is true when the command would exit with 0. The options are those of the
command in camel case (`sourceProfile`, `solutionRoots`, `publishedOnly`), `path` narrows the sweep by URL prefix,
and `limit` is a number. No report file is written.

```js
import { renderSweep } from 'paqvilo/mirage/acceptance';

const report = await renderSweep({ site: 'demo', expectations: 'render-expectations.yml', publishedOnly: true });
if (!report.ok) console.log(report.baseline.unexpected, report.baseline.changed);
```

Each entry of `runs[].results` has a `class`, the [answer class](../mirage/docs/liquid-parity.md#answer-classes) of the
page. `baseline.changed` lists `{ url, persona, was, now }` when an entry of the baseline pins a class.

### Native browser policy baseline

To opt in to a native browser policy baseline, import `observeBrowserPolicyDiagnostics` from
`paqvilo/mirage/acceptance`. Attach it to a read-only reference Chromium or Edge page before opening
the reference placement. Supply a Playwright page and `options.origin` (a credential-free HTTPS or loopback
origin). The observer checks both arguments before opening a CDP session. Use a fresh tab in the intended
signed-in browser context.

```js
const capturedAssets = [
  {
    referenceUrl: 'https://static.example.test/client.js',
    localPath: '/mirrored/client.js',
    sha256: capturedClientDigest,
  },
];
const observer = await observeBrowserPolicyDiagnostics(referencePage, { origin: referenceOrigin, capturedAssets });
try {
  await referencePage.goto(new URL('/example-page', referenceOrigin).href);
  const report = await observer.report();
  await runAcceptance({
    localUrl,
    outputDir,
    flows,
    channel: referenceBrowserChannel,
    nativeBrowserDiagnosticBaseline: { referenceOrigin, report, capturedAssets },
  });
} finally {
  await observer.dispose();
}
```

The observer verifies the browser's unload policy violation, header policy context and executed
static script bytes. The report includes the exact browser build and origin, and the page, frame
and asset paths. Select the channel matching the reference browser and configure a distinct
reference origin. Keep the report as project evidence. Reference observations expire after 30 days.
When observing several placements, call `report()` at each placement before navigating again so
its browser policy queries complete. Local runs record matched proofs in
`nativeBrowserDiagnosticComparison` and retain the raw console errors.

Pass `capturedAssets` when the reference document uses a script from an independent asset origin
and Mirage serves the captured bytes under its own origin. Omit the option for same-origin
scripts. Each of up to 128 mappings gives the credential-free HTTPS or loopback `referenceUrl`,
the `localPath`, and the lowercase SHA-256 hex digest of the captured script. Each reference URL
and each local path must be unique and omit query strings and fragments. Observed script requests
can carry a query string. The observer binds the full request URL to the executed script in memory
and records only the asset origin, path and verified digest. The local run verifies the same digest
at the configured local path and records both assets in the comparison proof. Each mapped proof
also requires an explicit unload denial in the received response for the document or ancestor
identified by the browser. The proof compares that frame's kind, path and canonical unload
allowlist digest. Capture this evidence with a fresh navigation that exposes the document's
received headers to the browser observer. The report omits other policy directives and response
headers.

`observePageLifecycle(page, { origin, maxRecords: 10000 })` and `observeContextLifecycle(context, options)`
are read-only Chromium observers. Await attachment (for a new page in an observed context,
`observer.ready()`) before navigating. They never intercept, sign in or change identity. A page observer
has `snapshot()`, `settle({ timeout: 5000, quietMs: 100, pollMs: 25 })` and `dispose()`. `settle()` returns
`settled` (no tracked portal work pending after the quiet period), `passed` (settled with no failures),
`waitedMs`, `requests`, `pendingRequests`, `supersededReads`, `failures`, `overflow`, `disposed` and
`closed`; the context version returns per-page reports in `pages` plus aggregate `settled`, `passed`,
`waitedMs` and `pendingAttachments` (pending attachment prevents success). Only a GET/HEAD read pending
when its frame detached or its document was replaced becomes `superseded-read`, or one that Chromium
aborted at the start or at the commit of the navigation that replaced its document, which it reports before
the commit. Any other failure seen before that proof stays a failure (Chromium can report an iframe abort
before its detach). Reports omit query values,
headers, cookies and bodies; reaching `maxRecords` sets `overflow` and prevents a successful settle.
`dispose()` removes listeners and CDP sessions without closing pages. A page that answers nothing, because its script
never ends, does not hold these observers or `observeBrowserPolicyDiagnostics`: attaching and `ready()` reject after
15 seconds, and `dispose()` stops waiting after 3 seconds.

## Shell capture and rich text

`connectRuntime().captureShell(path, { timeoutMs, richText })` returns the full report even for an HTTP
409 incomplete capture: check `applied` and `complete` (CLI success follows `applied`/`ready`;
`--strict` also requires `complete`). It has no deadline unless `timeoutMs` (or CLI `--timeout`) is set;
`SHELL_CAPTURE_TIMEOUT` warns that the server may still be working. Other errors carry `status` and the
parsed `response`. Non-JSON CLI captures print progress every 15 seconds; `--all` keeps each failed
site's message, `status` and `causeCode` and continues. `richText: false` (`--no-rich-text`) skips
editor resources; `shell: false` (`--only-rich-text`) reads only these.

Without a capture of every editor file (`richText.editorReady`; or a legacy core plus language resources), rich-text fields use a local
`Compatibility editor`, not CKEditor. It sanitizes with DOMPurify's HTML profile on load, `setData` and
serialization (scripts, event handlers, `javascript:` URLs, frames, objects, SVG and MathML are removed),
keeps paragraphs, tables and preformatted blocks stable across save/reopen, writes nothing for unchanged
content and stays read-only for read-only fields. A captured native editor uses CKEditor's own filtering.
The compatibility editor stands in the page, as the hosted `RichTextEditorControlV2` does: `resolveRichTextMode` reports
`page` for it. `editRichText` and `assertRichText` find the rendered editor whatever `mode` a flow names. `richTextBody`
returns a locator at once and needs the mode: `richTextBody(page, field, { mode: await resolveRichTextMode(page, field) })`.
[Forms and lists parity](../mirage/docs/forms-lists-parity.md) describes the editor.

Runner helpers: `richTextBody`, `resolveRichTextMode`, `settleHostModal`, `editRichText` and
`assertRichText`. Read-only observation helpers: `extractManagedRichTextControls(html)` (static control
manifests, resource lists and diagnostics, without instance values or authentication fields),
`findRichTextResource(portal, configUrl)` (one exported web-file descriptor, `undefined` when absent,
error when ambiguous) and `validateRichTextConfiguration(bytes)` (rejects unsupported or
credential-bearing configuration). Browser reads still need an authorized session with non-GET requests
blocked.
