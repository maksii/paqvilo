# Capabilities and preflight

Mirage reports what each local module, provider, operation and source component can do (the capability registry), and
what a run of your sources still needs (the preflight report).

## Fidelity levels

| Level              | Meaning                                                                                                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `inventory`        | Listed from source. Nothing runs it locally, or it answers a placeholder or a documented `501`/diagnostic.                  |
| `contract`         | Request and response shapes are honoured; the answer comes from a fixture, mock, declared-only adapter or reduced rule set. |
| `behaviour`        | The local runtime executes the documented behaviour.                                                                        |
| `native-qualified` | `behaviour` compared with a native environment in at least one named scenario.                                              |

A placeholder or mock never counts as `behaviour`. A call of a server logic or cloud flow in placeholder mode answers 501. A plug-in step, classic workflow or flow trigger in placeholder mode is skipped with a finding, so the write
succeeds without its logic. The registry refuses a `native-qualified` record or operation whose `evidence` does not
name a compared scenario (`{ scenario: '<id>' }`).

## Capability records

`mirage/lib/capability-registry.mjs` holds the registry. A record:

```js
{
  name: 'x-invented-rollup',          // unique; an EXTENSIONS entry uses its own name
  kind: 'organization-module',        // organization-module | host-surface | operation | provider | identity | service | inventory
  level: 'contract',
  operations: [{ name: 'Recalculate', level: 'behaviour' }, { name: 'MassRecalculation', level: 'contract' }],
  requires: ['metadata:FormulaDefinition', 'scheduler'],
  principal: 'platform', stateOwner: 'none', lifecycle: 'per-request',
  evidence: [{ scenario: 'compared-scenario-id' }],   // required for native-qualified
  // version defaults to the package version
}
```

Sources: `fromExtensions(list)` (each `EXTENSIONS` entry's `describe()`; none means `inventory`),
`fromOperations(items)` (operation and plug-in catalogue modes: `placeholder`, `disabled` and `unsupported` →
`inventory`; `mock` → `contract`; `exported`, `handler`, `clr`, `webhook` → `behaviour`), `fromProviders(descriptors)`
(the descriptor's kind kept as `providerKind`), `fromInventory(records)` (`<component>:<name>`),
`fromServices(registry)` and `add`/`addAll` (including a pack's `capabilities` export).

`normalizeCapabilityRecord` accepts every declared shape: string operations take the record level;
`contractOperations: [names]` and `operationLevels: { name: level }` set operation levels; kind `dataverse-extension`
reads as `organization-module`; levels `fixture`/`mock` read as `contract` and `disabled`/`placeholder` as `inventory`.
A record's level is the lowest of its operations (a stated level is kept when no operation is lower); a record without
operations must state one. Unknown fields are dropped and duplicate names refused.

### Registry API

| Call                                 | Result                                                                                                                                                                                                                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get(name)`, `list({ kind, level })` | Record copies.                                                                                                                                                                                                                                                                               |
| `summary()`                          | The legacy runtime capabilities (`powerPages`, `modelDriven`, `organization`) plus one boolean per `host-surface` record (its `enabled`, default `true`).                                                                                                                                    |
| `report({ scenario })`               | `{ modules, missing, unsupported }`. `missing` lists unprefixed `requires` that no record provides (prefixed ones such as `table:` or `secret:` are resolved by preflight); `unsupported` lists records and operations below `behaviour` (with a scenario, only those its `requires` match). |
| `assertExecutable(patterns)`         | `true` when every pattern matches a record or `<record>/<operation>` at `behaviour` or above; otherwise throws `DataError` `CapabilityUnavailable` with `details.gaps`.                                                                                                                      |

### Runtime registry

Each host builds one registry in `organization-host.mjs` and rebuilds it when the store revision, sources or operation
overrides change. It holds the host surfaces (`dataverseApi`, `setup`, `records`, `staff`, `personas`, `liveBridge`,
`portalRendering`, `canvas-apps`, `model-driven:offline`, `model-driven:custom-page` and `model-driven:dashboard`, plus
`canvas` at `behaviour` for headless logic, `codeApps` and `serverLogic` at `contract`), the installed organization
modules (`describe(api)` reports what this runtime wired), the shared facilities `store`, `scheduler`,
`loopback-network` and `providers.messaging`, the operation catalogue with the modes saved in `/_sim/`, connector,
storage (`provider:storage/<id>`), messaging, outbox, Power Fx and local-service providers, service fixtures, the flow
run store, the Solution inventory and pack `capabilities` records. A name used twice keeps the first; an invalid record
is skipped with `CAPABILITY_RECORD_INVALID`.

The runtime status (`GET /_sim/api/status`, `simulator.state()`, standalone `status()`) carries `capabilities`
(`summary()` with `canvas` and `codeApps` set to their levels) and `capabilityReport` (`report()`). The preflight
report's `runtime.capabilities` is `summary()` itself, so every entry there is a boolean.

## Preflight

```text
paqvilo mirage preflight (--project FILE [--portal ID] | --config FILE --site ID [--env ID] | --source DIR [--solution-root DIR ...])
                         [--runtime power-pages|model-driven|dataverse-api] [--preset ID] [--profile ID] [--deployment-profile ID]
                         [--scenario FILE] [--strict] [--fail-on none|error|warning|hint]
                         [--fail-on-rule CODE[,CODE]] [--summary] [--json]
```

Choose the example that matches your project, catalogue entry or exported sources. Replace the sample paths and site ID
with your own.

```sh
npx --no-install paqvilo mirage preflight --project ./mirage.project.yml --json
npx --no-install paqvilo mirage preflight --config ./paqvilo.config.yml --site portal --strict
npx --no-install paqvilo mirage preflight --source ./portal-export --solution-root ./solutions/Core --json
```

The text lists blocking requirements and errors first, then the other unsatisfied requirements and warnings. `--summary`
prints only the counts and those errors ([findings](../../docs/cli.md#findings)).

The exit status depends on requirements, not on findings:

| Option                           | Exit 1 when                                                                                        |
| -------------------------------- | -------------------------------------------------------------------------------------------------- |
| none                             | a requirement blocks in every mode, or one that the `--scenario` file names is not satisfied       |
| `--strict`                       | also when any other requirement in scope is not satisfied. A finding in `diagnostics` never counts |
| `--fail-on error\|warning\|hint` | also when a finding of that severity or a higher one is reported. The default is `none`            |
| `--fail-on-rule CODE[,CODE]`     | also when a finding with one of these codes is reported, whatever its severity is                  |

`--strict`, `--fail-on` and `--fail-on-rule` can be combined. With `--fail-on` the JSON report has `failOn`: the severity and the number of
findings that reached it. `mirage inspect` takes the same `--fail-on`; an information finding counts as a hint. With `--fail-on-rule` the
report has `failOnRules`: the number of open findings of each code. The rules of `paqvilo analyze` are refused there, because
preflight does not run that analysis.

The command resolves inputs like `serve`, loads the sources once and starts no listener. With `--profile` it uses the
settings of that startup profile, `nodeHeapMb` included. `--deployment-profile` selects one of the site's
[deployment profiles](deployment-profiles.md#select-a-profile-locally) for the report. It runs no
[`preStart` command](../../docs/configuration.md#start-commands-and-limits): create generated sources first. `composeHostDescription()`
composes the host over an in-memory store exactly as a running host of that configuration does, so its records match
`GET /_sim/api/preflight` of that host. Differences: operation modes are the source defaults (no `/_sim/` overrides).
The startup preset (`--preset`, else the site's `mirage.preset`) must exist. Preflight reads the registrations that a
complete preset holds: plug-in assemblies, types and steps, service endpoints, custom APIs and workflows. It runs `load`
or `createOwned` only when an exported step names a handler that no Solution holds. Otherwise the finding
`PRESET_REGISTRATIONS_NOT_READ` (information) says that what the preset registers is not in the report. Declared `localServices` are probed on loopback; each instantiated storage and messaging provider is probed
through its `preflight()` (see [storage providers](storage-providers.md#contract)); the portal is imported and the source
graph is bound with the active deployment profile (`--deployment-profile`, else the one pinned in the saved state, else the default), so a `pages`
file or module that stops a start stops preflight as well (exit 2).

`preflight(options)` from `paqvilo/mirage` returns the same report without exiting. It takes the `createSimulator`
options (including `connections`, `secrets`, `canvas`, `dataverse`, `projectRoot` and `packs`; already loaded packs go
in `loadedPacks`) plus `selectedProfile` (a configured deployment profile), `scenario`, `strict`, `env` and `preset`, and needs `sourceDir` or a non-empty `solutionRoots`.
It can also read a configuration: `config` and `site`, with an optional `profile`, or `projectFile`
([start a configured site or project](../../docs/public-api.md#start-a-configured-site-or-project)).
Without either it throws `TypeError`: `preflight(options) requires sourceDir (the exported portal directory) or
solutionRoots; got <the keys passed>.` For a standalone `runtime.kind` the message names `solutions:` and
`--solution-root` instead of the portal directory. The command accepts a standalone runtime without Solutions, as `start` does, and
warns with `SOLUTION_SOURCES_NOT_CONFIGURED`.

A running simulator answers the same report at `GET /_sim/api/preflight` and through
`simulator.preflight({ scenario, strict })`, using its live registry and saved operation modes. The route takes
`?requires=` (repeatable; forms a scenario named by `?scenario=`, default `request`) and `?strict` (`true` or `1`;
`false`, `0`, empty or absent is false; any other value answers 400 `InvalidQueryParameter` with `parameter: "strict"`).
A host does not start with a Solution root that cannot be read. Any other source that fails to load is listed as a
`solution-source` row.

### Strict acceptance

`runAcceptance({ ..., requires, strict })` (CLI `paqvilo mirage acceptance --requires <id> ... --strict`) reads
`GET /_sim/api/preflight` before any browser starts and calls `assertExecutable(requires)` on the reported modules: a
required capability that is missing or below `behaviour` fails the run with `CapabilityUnavailable`.

### Scenario file

```json
{ "id": "approval-flow", "requires": ["cloud-flow:*", "table:x_item", "dataverse-rollup/Recalculate"] }
```

Entries are requirement ids or patterns (`*` matches any run of characters, case-insensitive). Ids are `<kind>:<key>`:
source-graph ids (`table:x_item`, `environmentvariable:x_apibase`, `connectionreference:x_shared`, `webpage:<id>`) and
operation keys (`cloud-flow:<guid>`, `server-logic:<id>`, `plugin-step:<guid>`). A pattern that matches no requirement
is checked against source-graph components (satisfied at `behaviour`), then registry records and operations (satisfied
at `behaviour` or above, else `unsupported`), else reported `missing`. A scenario may also name a host surface
(`portalRendering`, `staff`, or `portalRendering/<row id>`): that brings all of the surface's rows into scope and adds a
`host-surface` row that is satisfied only when none of them is unsatisfied.

### Report shape

```jsonc
{
  "schemaVersion": 1,
  "kind": "paqvilo.mirage.preflight",
  "runtime": {
    "kind": "power-pages",
    "simulation": null, // the configured simulation level, or null
    // summary(): the runtime kind's three flags, then one flag per host-surface record
    "capabilities": {
      "powerPages": true,
      "modelDriven": true,
      "organization": true,
      "dataverseApi": false,
      "setup": true,
      "records": true,
      "staff": true,
      "personas": true,
      "liveBridge": true,
      "portalRendering": true,
      "canvas": true,
      "codeApps": true,
      "canvas-apps": true,
      "model-driven:offline": true,
      "model-driven:custom-page": true,
      "model-driven:dashboard": true,
      "serverLogic": true,
    },
  },
  "scope": {
    "scenario": { "id": "approval-flow", "file": "scenarios/approval.json" },
    "requires": ["cloud-flow:*"],
    "strict": false,
  },
  "sources": {
    "graphFingerprint": "…",
    "portal": {
      "sourceDir": "…",
      "layout": "standard-yaml",
      "dataModel": "standard",
      "platformFacts": {/* each fact: value, source, decides, settings, selects, infers */},
    },
    "layers": [{ "index": 0, "solution": "InventedCore", "version": "1.0.0.0", "type": "xml", "input": "…" }],
  },
  "modules": [/* registry.list() records; an inventory record takes its source-graph node's level and reason */],
  "requirements": [
    {
      "id": "cloud-flow:2222…",
      "kind": "cloud-flow",
      "source": { "file": "…" },
      "status": "placeholder",
      "reason": null,
      "resolution": { "by": null, "mode": "placeholder" },
      "message": "…",
      "inScope": true,
      "blocking": true,
    },
  ],
  "summary": {
    "total": 1,
    "satisfied": 0,
    "missing": 0,
    "placeholder": 1,
    "unsupported": 0,
    "disabled": 0,
    "secret": 0,
    "blocking": 1,
  },
  "diagnostics": [{ "code": "PACK_EXPORT_UNKNOWN", "pack": "invented-pack", "key": "customAPIs" }],
}
```

A Solution component's `modules` entry and its requirement row agree: a dashboard an app hosts is `behaviour` when every
component renders, else its entry `dashboard:<Name>` keeps `inventory` with `MD_DASHBOARD_COMPONENT_UNSUPPORTED`
([model-driven apps](model-driven-apps.md#sitemap-pages-and-dashboards)).

| `status`      | Meaning                                                                                                                                                                                                                                                                                                                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `satisfied`   | Resolved at `behaviour`.                                                                                                                                                                                                                                                                                                                                                    |
| `missing`     | An unbound connection reference, a required environment variable without a value, a missing Solution dependency (`INVENTORY_DEPENDENCY_UNRESOLVED`), absent component source files (`SOLUTION_COMPONENT_SOURCE_MISSING`), an unreachable local service or provider, a declared provider that was not created, an unmatched scenario entry, or a source that failed to load. |
| `placeholder` | A placeholder or mock operation, a canvas app listed at inventory level, a model-driven custom page (`CANVAS_NOT_RENDERED`), or a provider without `preflight()` (`resolution.by: 'declared'`).                                                                                                                                                                             |
| `unsupported` | An inventory-level component, an unsupported plug-in step, an inventory record with an error diagnostic, a registry record or operation below `behaviour` that a scenario names, or something a host detects but does not run (table below).                                                                                                                                |
| `disabled`    | An inactive workflow or a disabled operation.                                                                                                                                                                                                                                                                                                                               |
| `secret`      | A Secret environment variable (`ENVIRONMENT_VARIABLE_SECRET`); the [secret resolver](deployment-profiles.md#environment-variable-types-effective-values-and-secrets) satisfies it at run time and preflight never reads its value.                                                                                                                                          |
| `unknown`     | A provider probe ended by the idle guard (`PROVIDER_PREFLIGHT_TIMEOUT`).                                                                                                                                                                                                                                                                                                    |

Each [local correction](corrections.md) of the active profile is a `correction:<id>` row: `satisfied` when it applies, and
`missing` with `CORRECTION_NOT_NEEDED`, `CORRECTION_SOURCE_CHANGED` or `CORRECTION_TARGET_MISSING` when it no longer
matches the source. A correction that only a running Mirage can check, such as the roles of a contact, has no row.

A declared environment variable or connection reference that any configured profile leaves
[without a value](deployment-profiles.md#variables-and-connections-without-a-value) is a finding with those profiles and
what reads it.

A source that could not be loaded is a `solution-source:<hash>` row (hash of path and code, never of contents) whose
`reason` is the loader code: `SOLUTION_ROOT_READ_FAILED`, `SOLUTION_ROOT_UNSUPPORTED`, `SOLUTION_FOLDER_READ_FAILED`,
`SOLUTION_XML_READ_FAILED`, `SOLUTION_XML_TOO_LARGE`, `SOLUTION_XML_INVALID` (including a corrupt ZIP),
`SOLUTION_ENVVAR_INVALID`, `SOLUTION_INVENTORY_READ_FAILED`, `SOLUTION_YAML_INVALID`, `SOLUTION_YAML_EMPTY` or
`SOLUTION_ROOT_EMPTY`. A Solution dependency named only by component id is satisfied when a selected layer provides that
id.

Rows for what a host detects but does not run (`resolution.level` in brackets). Every `portal:` row carries
`surface: 'portalRendering'` and every `model-driven:` row `surface: 'staff'`:

| Row                                        | Reason                                                                                                                                        |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `portal:modern-list/<list>`                | `MODERN_LIST_FEATURES_UNSERVED`: actions other than details, edit, create, delete and download (`contract`)                                   |
| `portal:sharepoint-documents`              | `PORTAL_SHAREPOINT_DOCUMENTS_LOCAL`: a form with a Document Locations subgrid (`contract`)                                                    |
| `portal:pcf/<control>`                     | every reason the Power Pages host refuses a Solution control, then `PCF_DEPENDENCY_NOT_LOADED` (`contract`)                                   |
| `model-driven:pcf/<control>`               | `PCF_VIRTUAL_UNSUPPORTED`: a virtual component whose platform libraries the project does not supply (`contract`)                              |
| `model-driven:custom-page/<app>/<subarea>` | `CANVAS_NOT_RENDERED` (`behaviour`, `placeholder`: the canvas app runs headless); `MD_NAV_CUSTOM_PAGE` (`inventory`) when it does not resolve |
| `model-driven:offline/<profile>`           | `MD_OFFLINE_FILTER_UNSUPPORTED` (`contract`), or `MD_OFFLINE_PROFILE_MISSING` keyed by the app (`inventory`)                                  |
| `connector:<name>`                         | a custom connector with a blocking compilation diagnostic (that code)                                                                         |
| other                                      | `SOLUTION_YAML_COMPONENT_NOT_IMPORTED`, `ROLE_NOT_IMPORTED`, `FIELD_SECURITY_NOT_IMPORTED`, `MASKING_RULE_NOT_IMPORTED`                       |

`portal:enhanced-authorization` (`ENHANCED_AUTHORIZATION`, site states 1, 2 and 3) is `satisfied` at `behaviour`. Each
canvas app is a `canvas:app/<name>` row, `satisfied` at `behaviour` or `unsupported` (`CANVAS_CONTROL_UNSUPPORTED`, or
the source diagnostic); `canvas:rendering` (`CANVAS_RENDERING_BASELINE`, level `contract`) is `satisfied` only when
every app is readable and every control renders locally.

Preflight lists missing plug-in requirements for the steps that need them. It checks whether it can find the compiler
for the [selected host](dataverse-plugins.md#choosing-the-plug-in-host). It does not start the host or check whether
application control allows it to run.

| Row                          | Reason                                                                                                                                                                                                                                                                                                           |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toolchain:dotnet-sdk`       | `CLR_TOOLCHAIN_MISSING` means Mirage could not find the .NET Framework compiler for the default Windows host or the .NET 10 SDK or later for the modern host. To skip uploaded plug-in code, set `uploadedAssemblies: placeholder`.                                                                              |
| `plugin-build:<dll or path>` | `PLUGIN_ASSEMBLY_BUILD_STALE` (a source is newer than the build), `PLUGIN_ASSEMBLY_BUILD_INVALID`, `PLUGIN_ASSEMBLY_SOURCES_UNAVAILABLE` or `PLUGIN_ASSEMBLY_BUILDS_UNAVAILABLE` (the `pluginAssemblyBuilds` folder does not exist); `diagnostics` has the finding with its `file`, `sourceFile` or `sourceRoot` |

A [Solution root that cannot be read](bootstrap-and-sources.md) is `blocking` in every mode, because a runtime refuses to
start with it. Its row names the path in `root`, and its `reason` says why: an absent path, a folder without read
permission, a corrupt ZIP or a malformed manifest. A root that holds no Solution (`SOLUTION_ROOT_EMPTY`) is a warning; its
row blocks only with a scenario or `--strict`.
An unreachable local service declared `required: true` is `blocking` in every mode, even outside a scenario's scope.
So is `state:pack-rules`, a saved state with a rule that the loaded packs cannot run, and `state:datasets`, one
whose datasets this start would change although the state does not say what they wrote. Other differences between the state
and the packs are `diagnostics` ([changed packs and kept state](data-packs.md#changed-packs-and-kept-state)).
Any other requirement is `blocking` only when it is in scope, not satisfied, and a scenario or `--strict` asks for
blocking. Without a scenario every requirement is in scope; with one, unused unsupported features do not block.
`diagnostics` holds pack export diagnostics, `CAPABILITY_REQUIRES_UNREGISTERED`, deployment-profile diagnostics, the
loader failures behind `solution-source` rows, the plug-in build findings and the findings behind `portal:` rows. The
text output prints each warning or error that no requirement line explains.

The report never contains configured values: secrets, connection strings and connection ids appear only as present or
absent, and a probe message names the variable or loopback origin, never its value.

### Flow grants

A `cloud-flow` row of a flow with Dataverse steps carries `details`, the grants its flow identity needs (a pack
`flowIdentities` entry or a connection principal; a local user's roles cover them instead). `mirage inspect` says for each
activated flow [what else it needs](operations.md#what-an-exported-flow-needs):

```json
{
  "grants": [
    { "entity": "x_item", "operations": ["read", "update"] },
    { "entity": "x_item_tag", "operations": ["create"] },
    { "message": "x_Echo", "operations": ["execute"] }
  ],
  "unresolved": [{ "action": "Get_a_row", "reason": "The table is not known." }]
}
```

The list covers the row trigger's table, the tables each action reads or writes (lookup binds, related rows and the rows that activity parties bind, `$expand` and FetchXML
tables, both sides of a relationship and its intersect table) and the messages of bound and unbound actions. Mocked and
disabled actions need none. A table, relationship, action name or whole row that only the run knows is in `unresolved`; a fixed
expression and the inputs of a Compose are read. Grants
that only the run can require (cascades, plug-ins) are not listed.

`operations` is the full list, under which every action has its grants. `"onlyWhenMissing": ["create"]` marks the ones of it that only
an "Update a row" without a row needs: the action creates the row when no row has the id. A project whose rows always exist may
leave a marked operation out of its identity. `onlyWhenBound` marks in the same way what only a bind needs that an expression
builds and that can be null. A bind needs `read` on the table of the
bound row; explicit grants have no operation for Append and Append To.

### Exit codes

| Code | Meaning                                                                                                  |
| ---- | -------------------------------------------------------------------------------------------------------- |
| `0`  | No blocking requirement in scope.                                                                        |
| `1`  | At least one blocking requirement.                                                                       |
| `2`  | Invocation or configuration error (unknown option, unreadable or invalid scenario, invalid source, ...). |

An invalid scenario file is reported as `--scenario file <path> is not a valid scenario: <reason>.`, a file that is not
JSON as `--scenario file <path> is not valid JSON (line <n>, column <n>).` and a missing one as
`--scenario file not found: <path>. Pass an existing file.`

`preflightExitCode(report)` from `mirage/lib/capability-report.mjs` returns the same codes.
