# External data packs

A data pack is a trusted JavaScript module that your project registers to supply local data, personas, configuration
presets and handlers that the exports cannot describe. Project data, personas, generators, backend rules, fixtures and
tests belong to the separate project, never to the toolkit. Mirage itself ships only the generic presets `empty-local`,
`open-sandbox`, `strict-permissions` and `contact-demo`.

## Register a pack

Loading a module executes its JavaScript, so packs are never discovered: register each one explicitly in
`sites.<id>.mirage.dataPacks`, `defaults.mirage.dataPacks`, a Mirage project's `dataPacks`, or with `--pack-module`.
Catalogue modules resolve from the catalogue directory and project modules from the project file. Embedded callers pass
modules or loaded packs as described in [public API](../../docs/public-api.md#bind-project-packs-once). The
[project starter](../../examples/project/README.md) contains a complete pack.

```js
export default {
  id: 'customer-demo',
  name: 'Customer demo',
  description: 'Invented local records for this project',
  matches: ({ portal }) => portal?.website?.name === 'Customer portal',
  presets: () => ({
    'customer-demo': {
      name: 'Customer demo',
      description: 'Small deterministic fixture',
      mappings: { sample_item: { entitySet: 'sample_items', idColumn: 'sample_itemid' } },
      tables: { sample_item: [{ sample_itemid: '11111111-1111-4111-8111-111111111111', sample_name: 'Demo' }] },
    },
  }),
  generators: {},
  personas: [],
  plugins: [],
};
```

`validatePack` (from `paqvilo/mirage/packs`) enforces the core shape when a pack loads:

| Key                                               | Rule                                                                                                                                                                                                      |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                              | Required; matches `/^[a-z0-9][a-z0-9._-]*$/`. Pack and preset IDs must be unique.                                                                                                                         |
| `name`, `description`                             | Required non-empty strings.                                                                                                                                                                               |
| `matches({ portal })`                             | Required. The pack is active for a portal only when it returns exactly `true`. Without a portal (standalone runtime) every registered pack is active and `matches` is not called.                         |
| `presets({ portal, metadata, options })`          | A pack with no data presets may omit this function if it declares `configurationPresets` or at least one scene.                                                                                           |
| `generators`                                      | Optional object of functions. Mirage validates the shape but never calls them; `data generate` uses `dataset`.                                                                                            |
| `personas`, `plugins`                             | Optional arrays: legacy persona list and declarative plug-in rules.                                                                                                                                       |
| `personaCatalog`                                  | Optional data property; see [persona catalogues](persona-catalog.md).                                                                                                                                     |
| `dataFiles`                                       | Optional data property: writable DATA files; see [simulation levels](simulation-levels.md).                                                                                                               |
| `configurationPresets`                            | Optional; see [pack configuration presets](#pack-configuration-presets).                                                                                                                                  |
| `webApiErrorTemplates`, `dataverseErrorTemplates` | Optional data properties; see [captured error templates](#captured-error-templates).                                                                                                                      |
| `dataverseMetadataDocument`                       | Optional data property: a captured `$metadata` document; see [captured organization metadata](#captured-organization-metadata).                                                                           |
| `dataset`, `profiles`, `parity`                   | Optional: `dataset({ profile, seed, counts, portal, metadata, records })` returns the fragment `data generate` merges; `profiles` (an object) limits accepted `--profile` names; project parity fixtures. |
| `datasets`                                        | Optional map of [startup slices](#startup-profiles) to fragments or functions that return fragments.                                                                                                      |

Every other key is a [recognized export](#recognized-exports) or produces a `PACK_EXPORT_UNKNOWN` diagnostic. A preset
owns no file: where writes persist depends on the [simulation level](simulation-levels.md) and the pack's `dataFiles`.

## Presets

`presets()` returns an object of preset bodies or descriptors. Listing never generates rows; body generation is
memoized. A stored builtin descriptor resolves through the explicitly supplied portal library, and an unavailable
project descriptor is reported, never replaced. Do not import `data.mjs` or `presets.mjs` at pack module top level if
that creates a registry cycle; generators may import runtime utilities lazily.

| Form                                   | Behaviour                                                                                                        |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Body                                   | `{ name, description, mappings, tables, permissions?, personaRoles?, contactRoles?, configurationPreset?, ... }` |
| `{ name, description, load() }`        | Lazy body, memoized; each use receives a detached copy. Wins when `createOwned` is also present.                 |
| `{ name, description, createOwned() }` | Ownership transfer for large generated presets (see below).                                                      |

A body can name a [situation](time.md#situations) as `timeSituation`: a new state that starts with the preset begins with
it. A date in a row can be relative to now, such as `{ $time: '-1h' }` ([texts](time.md#writing-a-time)).

Each form takes an optional `version`, a string or a number. Raise it when the data of the preset changes: a state that
the earlier version seeded then says so ([changed packs and kept state](#changed-packs-and-kept-state)).

`createOwned({ records })` must return synchronously (an `async` factory or a returned promise is rejected as a preset
that did not load an object) and must return a new private plain body on every call; do not keep or reuse its rows,
arrays, mappings or other mutable objects after returning. When a runtime applies the preset, `records` is that
runtime's store and [`records.table()` streams rows](state-storage.md#paged-record-storage) into paged record storage; a
read without a store (a direct `library[id]` preview) gets ordinary arrays. The toolkit then adopts the body without
cloning a second copy. Each application builds a fresh body, so use deterministic IDs and a seed when reapplication must
reproduce the same data. A direct `library[id]` read memoizes a separate preview; editing it does not edit the factory.

```js
presets() {
  return {
    'invented-volume': {
      name: 'Invented volume dataset',
      createOwned: () => buildDataset({ seed: 42 }), // your project's generator
    },
  };
}
```

A project test that constructs a `DataStore` directly owns its record storage: a store with a state file keeps streamed
records in `<state file>.records`, and one without creates a `paqvilo-record-state-*` directory in the operating
system's temporary directory. Call `store.close()` (alias `store.closeRecordStorage()`) when done; it closes every
record session and removes that directory. If a session fails to close, the call throws, keeps the remaining files and
can be retried. `createSimulator()` and the offline `data` commands close their own stores.

Applying a business-data preset to a portal keeps the organization-owned tables, staff grants, credentials and imported
schema it does not mention; explicit table or mapping entries replace their targets. A mapping's `fields` may declare
columns of a table an imported Solution defines (a column the environment has but no exported Solution lists); they stay
declared when the Solution is imported again, and the Solution's definition wins for a column both declare.

Seeded rows receive what Dataverse records on create, so a preset spells out only business values. With Solution
metadata (a site-bound context or runtime), omitted two-option and choice columns get their `AppDefaultValue`, the
state its default status reason, and `createdon`/`modifiedon` and `{SEQNUM}` autonumbers are filled. Once the runtime's
organization exists, rows without `ownerid`, `createdby` or `modifiedby` get its SYSTEM user (and, as owner, its
business unit) in the columns their table declares (Solution attributes or mapping fields); the simulated platform's
own tables are left alone. Values a row carries are kept. A pack-binding context without a site (no Solution metadata)
leaves rows as written.

When a runtime applies a preset, adds rows from a profile dataset or loads a pack DATA file, it assigns missing
`versionnumber` values from the same counter as Dataverse writes. Explicit versions are preserved. A query with
`$filter=versionnumber gt 0` sees the new rows immediately, and each row's version matches its ETag. Keeping a
checkpoint in bootstrap mode keeps its rows as they are. Back up any local edits before reapplying an older preset.

Choose fixture versions well below `Number.MAX_SAFE_INTEGER` (9,007,199,254,740,991). The organization counter
must be able to advance past the highest imported version. If it runs out of exact integers, the next allocation
fails with `NumericVersionOverflow` to prevent two writes from sharing an ETag.

Write a choice as its option number, the form a write stores. A preset row may also hold the pair
`{ value: 1, label: 'Male' }`: reads, filters, sorting and plug-ins use its `value`, and an update of another column,
`UpdateMultiple` included, keeps the pair. Two limits apply. A `groupby` answers the pair as stored, and an SDK write
accepts only the number.

The `settings` of a preset or of an initial state are the runtime's own, such as `permissionMode` or `collation`. A key
that nothing reads changes nothing: it is reported as `STATE_SETTING_UNKNOWN` with the nearest known key, or with the
place where it belongs (the `simulator` section, `observed` of the site, or `simulator.portalOverrides.settings` for a
site setting).

### Check preset rows

To check fixtures, use `schemaFieldIndex(schema, tableNames)` or `fieldIndexFromMappings(mappings)` from
`paqvilo/mirage/fixtures`, then `schemaViolations(tables, index)`:

```js
import { importSolutionData } from 'paqvilo/mirage';
import { formatViolations, schemaFieldIndex, schemaViolations } from 'paqvilo/mirage/fixtures';

const { schema } = await importSolutionData(['./solution']);
const index = schemaFieldIndex(schema, Object.keys(preset.tables));
assert.deepEqual(formatViolations(schemaViolations(preset.tables, index)), []);
```

| Kind                                             | Reported                                                                                                                 | Needs                                        |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| `unknown-column`, `option-value`, `option-label` | A column, choice or choice label the table does not have                                                                 | A complete table                             |
| `max-length`                                     | Text longer than the column                                                                                              | The column's `MaxLength`                     |
| `lookup-target`                                  | A reference to a table the lookup does not allow                                                                         | The lookup's relationships                   |
| `lookup-shape`                                   | A lookup without a text `id`, such as a bare GUID, or with a table name that is not a text; write `{ id, logical_name }` | The column type                              |
| `lookup-id`                                      | A reference whose ID has another form than the option `lookupId` asks for                                                | The column type and `lookupId`               |
| `value-type`                                     | A value the column type cannot hold: text in a whole number, a number in a two-option column                             | The column type                              |
| `value-precision`                                | More decimals than the column keeps (a write would round the value)                                                      | The column's precision                       |
| `value-range`                                    | A number outside the column's minimum and maximum, or a date before 1753                                                 | The column type; its range when declared     |
| `status-state`                                   | A `statuscode` of another `statecode`. An omitted `statecode` counts as active (0), as in a seeded row                   | The states of the status reasons             |
| `platform-value`                                 | A value in an autonumber, calculated, rollup or formula column                                                           | The column's definition and `platformValues` |
| `duplicate-key`                                  | Rows with different IDs and the same alternate key. Case, accents and trailing spaces do not make a difference           | The table's alternate keys                   |

A partial export checks what it declares, so an undeclared column, key or choice is never reported. Null and empty
values pass, and a key with an empty column is not compared. IDs may be readable text, unless you ask for a form of the
lookup IDs: `schemaViolations(tables, index, { lookupId: 'guid' })` requires GUIDs, and a function
`(id, { table, column, target }) => boolean` applies your own check. The option `platformValues: true` reports rows that
fill a column whose value the platform gives; leave the column out, and a seeded row gets its autonumber. Money columns that take their
decimals from the organization or the currency have no precision check. A mapping index includes both Solution metadata
and declared pack fields. An index has a `version`: `schemaViolations` refuses one that another version of Mirage built,
so build a saved index again after an upgrade. Check the tables of a preset or dataset, not the state of a running Mirage: some of its own system and
portal configuration rows store bare IDs.

To share a key value on purpose, filter the result:

```js
const shared = ({ kind, key, value }) => kind === 'duplicate-key' && key === 'x_locationkey' && value[0] === 'HQ';
const violations = schemaViolations(tables, index).filter((violation) => !shared(violation));
```

A dataset is checked in the same way when it is applied, also by `mergeDataset()` and `data generate`, and is refused with
`DATASET_SCHEMA_VIOLATION`, which names the rows. Two things differ: alternate keys are compared over all rows of the
state, and a `statuscode` without a `statecode` counts for the state that the existing row has. The options `lookupId` and
`platformValues` are only for your own tests. The rows of a preset are not checked when it is applied.
Use `findDanglingLookups` separately to check that the referenced rows exist.

### Web-role assignments in a preset

```js
personaRoles: [{ contactId: '22222222-2222-4222-8222-222222222222', roles: ['Reviewers'] }],
```

The contact must exist in the resulting data. Role names resolve exactly (case-sensitive) against active web roles of
the selected portal export; a missing or duplicate name rejects the preset. The list replaces the runtime's explicit
contact-role assignments (`[]` clears them; omitting the key keeps them). The lower-level `contactRoles` takes
`{ contactId, roleId }` pairs; `personaRoles` wins when both are present. Assignments still pass through exported table
permissions and the automatic authenticated and anonymous roles, and never change live memberships or a catalogue's role
tags.

## Startup profiles

Use `sites.<id>.mirage.profiles` or `defaults.mirage.profiles` to select a team's view and data on one Power Pages
site. The example assumes that a registered `sample` pack defines the `core` preset and a dataset generator. Its
catalogue includes a `reviewer` persona in the `review` group. The site also declares a `development`
[deployment profile](deployment-profiles.md).

```yaml
profiles:
  team-a:
    preset: core
    datasets:
      - { id: common, pack: sample }
      - { id: review, pack: sample, profile: reviewers, seed: 42, counts: { items: 20 } }
    defaultPersona: reviewer
    personaGroups: [review, common]
    startPath: /review/
    deploymentProfile: development
    environmentVariables: { sample_ServiceUrl: 'http://127.0.0.1:41234/' }
    operations:
      'plugin-step:11111111-1111-4111-8111-111111111111': { mode: clr }
    dataverse: { enabled: true, port: 0 }
    companionServices:
      - name: review-service
        command: [node, server.mjs]
        cwd: services/review
        env: { PORT: '41234' }
        readinessUrl: http://127.0.0.1:41234/ready
        rewriteFrom: ['https://review.example.test/']
  team-b:
    preset: core
    datasets:
      - { id: common, pack: sample }
      - { id: intake, pack: sample }
    startPath: /intake/
```

```sh
paqvilo mirage dev --site portal --profile team-a
# After stopping dev, use the same local state for team B.
paqvilo mirage start --site portal --profile team-b --dataverse-enabled --dataverse-port 0
paqvilo mirage stop --site portal
```

On a site with startup profiles, `--profile` names one of them; choose the browser profile with `--browser-profile`,
`browser.profile` or `PAQVILO_PROFILE`. The [generated editor files](../../docs/project-scaffold.md#editor-refresh) do
this and add one task for each startup profile.

From a test or an embedded tool, pass the ID to
[`createSimulator({ config, site, profile })`](../../docs/public-api.md#start-a-configured-site-or-project).

A profile can build on another one with `extends`:

```yaml
profiles:
  base: { preset: core, startPath: /review/, environmentVariables: { sample_Region: north } }
  api:
    extends: base
    environmentVariables: { sample_ServiceUrl: 'http://127.0.0.1:41234/' }
```

`api` starts with every setting of `base`. Its own settings replace the inherited ones, lists included.
`environmentVariables`, `operations`, `pluginRules`, `dataverse` and `providers` merge by name. The names of variables and
operations are the same in any letter case, and IDs with or without braces. A profile extends one
profile, which can extend another. The parent may stand in `defaults.mirage`, in the organization, in the site or in
`paqvilo.config.local.yml`. An unknown ID or a cycle fails when the configuration is read. YAML merge keys (`<<: *base`) also work
in catalogue and project files. They copy the anchor's settings and merge nothing by name.

A profile sets `providers` for the services that only it needs. This site opens the
[Azure SDK endpoints](azure-sdk-endpoints.md) for one team and leaves them off for the other:

```yaml
profiles:
  pages: {}
  functions:
    providers:
      azureEndpoints: true
      messaging:
        local: { kind: local-queue, queues: { orders: {} } }
```

The settings merge over the site's `providers`. A storage or messaging provider, a route or an entry of
`messaging.endpoints` replaces the site's entry of the same name. `outbox` and `azureEndpoints` merge by field, so
`azureEndpoints: { serviceBus: false }` closes one endpoint of the site and `azureEndpoints: false` closes them all.
`azureEndpoints: true` keeps the site's settings, also an endpoint that the site closes. The sites of a
[shared organization](toolkit-integration.md#shared-organizations) must not set the same provider differently.

Profiles and companion services can share operation modes and rule switches through
[operation groups](operations.md#operation-groups). Modes that every start needs belong in
[default modes](operations.md#default-modes).

- `start`, `dev` and `serve` accept `--profile`, `--dataverse-enabled` and `--dataverse-port N`. Either Dataverse flag
  enables the API, preserving other settings such as applications. Port 0 chooses a free port. Explicit CLI values
  win. For `dev` on sites without startup profiles, `--profile` keeps selecting a browser profile. With startup
  profiles, name the browser profile with `--browser-profile`, `browser.profile` or `PAQVILO_PROFILE`; beside
  `--browser-profile`, `--profile` is always a startup profile.
- Startup profiles default to `presetMode: bootstrap`. The preset seeds a new state once. Mirage applies datasets
  in order, with the slice ID as the default generator profile. A pack's `datasets[profile]` supplies a fragment or
  a function that returns one. When absent, Mirage uses the pack's `dataset` function. Both functions receive
  `{ profile, seed, counts, portal, metadata, records }`. `portal` and `metadata` are the imported portal and Solution
  metadata that `presets()` gets, so a slice can read table columns from the import instead of a committed copy.
  `records.table(rows, { primaryKey })` streams many rows into [paged record storage](state-storage.md#paged-record-storage).
  Rows merge by primary key, existing edits survive by default, and explicit dataset `personaRoles` add memberships.
  See [additive dataset fragments](#additive-dataset-fragments) for opt-in patches and group label changes.
  `provenance.datasetSlices` tracks successful IDs across team switches, so give each slice a stable, state-wide
  unique ID. A saved slice from a different explicit pack requires a fresh ID. A failed generator publishes
  none of that [portal's batch](toolkit-integration.md#shared-organizations). An explicit
  `--preset-mode always` reapplies the base and can replace data, including earlier slices. For a pack that changed
  after a slice was applied, see [changed packs and kept state](#changed-packs-and-kept-state).
- What a dataset brought stays in the state when a later start uses another profile. Mark it `temporary: true` to have
  it [taken back](#temporary-datasets) then.
- Applying a preset in the administration adds the profile's datasets again. A reset rebuilds the startup preset and then
  the datasets, as a new state gets them.
- `dev` opens `startPath` unless `--path` overrides it. `defaultPersona` highlights a catalogue key in the picker.
  `timeSituation` names the [situation](time.md#situations) that a new state starts with.
  `personaGroups` lists groups in display order and hides other groups and uncatalogued contacts. These are display
  choices only: `/_sim/sign-in?persona=KEY`, launches and test sessions accept every persona and scenario of the
  state. **Show all groups** in the sign-in, identity-provider and administration pickers and in the Lense dev panel lists the hidden ones too. Each browser still signs in locally and retains its own cookies. `runtime.startupPreset` in
  `mirage start --json` reports the selected profile, path, persona and installed slice IDs for that profile.
  `appliedDatasets` identifies the ones this listener added during startup.
- `startupTimeout`, `preStart` and `nodeHeapMb` in a profile replace the site's
  [start commands and limits](../../docs/configuration.md#start-commands-and-limits).
- The selected deployment profile, environment values and [operation modes](operations.md) are launch defaults.
  Existing explicit administration overrides and pins still win. The launch defaults do not overwrite those settings.
- `corrections: all`, `faithful` or `none` sets which of the site's [local corrections](corrections.md) apply when the
  profile starts. `--corrections` and a choice saved in `/_sim/` win.

For a profile with `datasets: [common]`, Mirage looks for a registered pack declaring `datasets.common` or
a generator declaring `profiles.common`. If none declares the name, a single generator without a profile list
can supply it. Multiple matches require an explicit pack. For example, to enrich existing records with
the [fragment below](#additive-dataset-fragments), export `datasets: { review: fragment }` from the `sample` pack.

```yaml
profiles:
  review:
    preset: core
    datasets:
      - common
      - { id: review, pack: sample, patchRows: true, groupMetadata: slice }
```

### Companion services

Set `sites.<id>.mirage.companionServices` to start services with the site even when you omit `--profile`.
A startup profile inherits the site's list unless it declares its own list, directly or through `extends`.
Use `companionServices: []` in a profile to run without the site services.

To run a .NET Azure Functions project as a companion, use the [local Functions host](azure-functions.md).
A start can [build the .NET project](companion-builds.md) of a companion first.

A companion runs **trusted local code with Mirage administration access**. Use an argument array and a working
directory under the catalogue folder. Mirage chooses a free port for each service, as with `port: 0`, and asks
`readinessPath` (default `/`) whether the service is ready. Bind the child to `127.0.0.1` on the supplied `PORT`. For a
program with a port of its own, state `readinessUrl` with that port, as above. Mirage reserves all ports before starting the first service. It starts services in order, waiting for a
successful loopback GET without following redirects. A ready listener already on a fixed port is refused.
The startup guard defaults to 120 seconds and accepts `timeoutMs` from 1,000 to 300,000.

#### Your own listeners

Node closes an idle connection after five seconds by default, and a pooled client (.NET `HttpClient`, Node `fetch`) that
writes its next request at that moment gets a connection reset. Pass a server of your own to `keepIdleConnections`, the
setting of Mirage's listeners: your client and your close (`server.closeAllConnections()`) then end the connections.

```js
import http from 'node:http';
import { keepIdleConnections } from 'paqvilo/mirage';
keepIdleConnections(http.createServer(handle)).listen(Number(process.env.PORT), '127.0.0.1');
```

This example assumes six imported text variable definitions, a pack rule named `simulate-replies` and an exported
plug-in step. The worker uses a temporary secret for the synthetic local application declared alongside the profile.
Never use a production credential.

```yaml
dataverse:
  enabled: true
  port: 0
  applications:
    - appId: 11111111-2222-4333-8444-555555555555
      displayName: Local worker
profiles:
  integration:
    companionServices:
      - name: relay
        command: [node, relay.mjs]
        readinessPath: /ready
        passEnv: [SAMPLE_RELAY_ROOT]
        captureStderr: true
        rewriteFrom: ['https://relay.example.test/']
        environmentVariables: { sample_Relay: '${origin}/messages' }
      - name: worker
        command: [node, worker.mjs]
        readinessPath: /health
        env:
          RELAY_URL: '${relay.origin}'
          TOKEN_ENDPOINT: '${authorityUrl}/oauth2/v2.0/token'
          WORKER_CLIENT_SECRET: '${clientSecret}'
        admin: false
        entraAuthority: local
        clientId: 11111111-2222-4333-8444-555555555555
        pluginOutbound:
          rewrites:
            - { from: 'https://worker.example.test/', to: '${origin}/api/' }
        environmentVariables:
          sample_Worker: '${origin}'
          sample_ClientId: '${clientId}'
          sample_ClientSecret: '${clientSecret}'
          sample_Tenant: '${tenantId}'
          sample_Authority: '${authorityUrl}'
        pluginRules: { simulate-replies: false }
        operations:
          'plugin-step:11111111-1111-4111-8111-111111111111': { mode: disabled }
```

- In a service's `command`, `readinessPath`, `readinessUrl`, `env`, `environmentVariables`, operation responses and
  rewrite destinations, `${origin}` names its origin. `${relay.origin}` names the service called `relay`. A readiness
  address must stay on the service's own origin. Each `rewriteFrom` prefix routes CLR HTTP to the service's
  loopback origin, preserving the remaining path and query. Use `pluginOutbound.rewrites` for a different base path.
- `${dataverseOrigin}` names the origin of the running Dataverse API in the same settings, such as
  `env: { API_URL: '${dataverseOrigin}/api/data/v9.2/' }`. Startup fails and names the service when the API is disabled.
- `${portalOrigin}` names the origin of the portal, or of a standalone runtime, in the same settings. It also has the
  port that Mirage chose for the portal.
- `${paqviloCli}` names the command-line script of the toolkit that runs Mirage, and `${paqviloNode}` its Node.js program.
  Write `command: ['${paqviloNode}', '${paqviloCli}', mirage, functions-host, ...]` to start a toolkit command. A path such as
  `node_modules/paqvilo/bin/paqvilo.mjs` still works, but only when the toolkit is installed in the `cwd` of the service, not with a
  linked or global installation or one at the root of a monorepo. `node` alone is the first one on `PATH`, which can be
  another version or missing.
- `browserAccess: true` lets the pages of the portal call the service while
  [`confinePortalPages`](content-security-policy.md#pages-that-call-a-companion-service) is on.
- `cwd`, `logFile` and the prefixes in `rewriteFrom` and `pluginOutbound.rewrites[].from` are used as they are written.
  A placeholder there stops the start.
- An unknown placeholder, such as `${dataverseorigin}` or `${relay.url}`, fails startup. The error names the service, the
  setting, close matches and the known placeholders. Write `$${name}` for the text `${name}` itself, for example
  `LAYOUT: '$${longdate} $${message}'`. A name in capitals, such as `${HOME}`, reaches the service as it is written, for a
  shell or program that expands it. Mirage does not replace it and reports `COMPANION_VARIABLE_NOT_REPLACED`, unless you
  write `$${HOME}`. Other forms, such as `${HOME:-x}`, always stay as they are. A `command` can hold the code of a
  shell or of another language, so it keeps every `${...}` that is no placeholder of Mirage and reports it with the same
  code.
- The child gets its declared string `env` and a limited system environment: command paths, the home, temporary and
  program folders, `DOTNET_ROOT`, `NUGET_PACKAGES`, the names of the system and processor, language and time zone.
  `MIRAGE_ORIGIN` is the administration origin, `MIRAGE_CSRF` supplies the `x-sim-csrf` header, `MIRAGE_PORTAL_ORIGIN`
  is the portal and `MIRAGE_COMPANION_ORIGIN` is the service itself. `MIRAGE_DATAVERSE_ORIGIN`, `MIRAGE_TENANT_ID` and
  `MIRAGE_AUTHORITY_URL` are empty when the API is disabled. Set `admin: false` to omit `MIRAGE_CSRF` from the child
  environment. The process still runs as trusted local code.
- A .NET build in a service starts no shared build server: Mirage sets `MSBUILDDISABLENODEREUSE=1`,
  `DOTNET_CLI_USE_MSBUILD_SERVER=0` and `UseSharedCompilation=false`. A value in `env` or `passEnv` takes precedence.
- For a service command starting with `dotnet` (on Windows also `dotnet.exe`), Mirage checks the service's `DOTNET_ROOT`
  for a .NET 10+ SDK, then keeps a command on `PATH` even if only the runtime is installed. Otherwise it looks for an SDK
  in the folders that it searches for [CLR plug-ins](dataverse-plugins.md): on Windows `%ProgramFiles%\dotnet`,
  `%USERPROFILE%\.dotnet` and `%LOCALAPPDATA%\Microsoft\dotnet`, in order; on macOS and Linux `~/.dotnet` first, then the
  folders of the installer, Homebrew and system packages. An explicit executable path is used as written.
- On macOS and Linux a service without `DOTNET_ROOT` and without `dotnet` on `PATH` also gets the folder of that SDK as
  `DOTNET_ROOT`, for a script or a built .NET program that looks for .NET itself.
- On Windows the case of a name in `env`, `passEnv` and the `.env` file does not matter.
- With [Azure SDK endpoints](azure-sdk-endpoints.md) on, the child also gets `MIRAGE_AZURE_STORAGE_CONNECTION_STRING` and
  `MIRAGE_SERVICEBUS_CONNECTION_STRING`. `${storageConnectionString}` and `${serviceBusConnectionString}` place them in
  `env` or `environmentVariables`. Mirage masks them like the client secret.
- `entraAuthority: local` requires the local Dataverse API and redirects CLR Entra requests to it. Only a service
  selecting a seeded confidential application through `clientId` receives `MIRAGE_CLIENT_ID` and `MIRAGE_CLIENT_SECRET`.
  Mirage generates a secret per service, keeps its verifier in memory and removes it when the group stops.
  If the registration names a `secretEnvironmentVariable`, supply that local value before starting Mirage.
  Restart the profile after changing it. The registration's grants and roles still apply.
  Use `MIRAGE_AUTHORITY_URL` with `/oauth2/v2.0/token` for local grants. Keep credentials out of configuration,
  command arguments and logs.
- `managedIdentity: true` lets a service get tokens from the local
  [managed identity endpoint](dataverse-api.md#managed-identity-and-federated-credentials) with `DefaultAzureCredential`
  or another Azure identity library. It selects the first of `dataverse.managedIdentities`. Give a client ID, such as
  `managedIdentity: 33333333-3333-4333-8333-333333333333`, to select another one; the service then also gets
  `AZURE_CLIENT_ID`. The other variables follow `dataverse.managedIdentity.mode`:
  - `appservice`: `IDENTITY_ENDPOINT` and `IDENTITY_HEADER`.
  - `imds`: `AZURE_POD_IDENTITY_AUTHORITY_HOST` and `IMDS_ENDPOINT`.
  - `arc`: `IDENTITY_ENDPOINT` and `IMDS_ENDPOINT`. Microsoft's libraries read Arc secrets only from the Azure Arc agent
    folder, so use this mode with your own client.

  Startup fails without the local Dataverse API or a matching identity, or if `env` or `passEnv` names one of these
  variables. Mirage masks the identity header in logs, traces and captured stderr.

- `${tenantId}`, `${authorityUrl}` and `${dataverseOrigin}` use the running Dataverse API. `${clientId}` and
  `${clientSecret}` use the service's own local application. The IDs and addresses work in every setting that takes
  `${origin}`. `${clientSecret}` and the two connection strings work only in `env` and `environmentVariables`, so no
  secret reaches a command line or an address. A value that is not available fails the start. The error names the placeholder, the setting
  and what to switch on: `dataverse.enabled`, the service's `clientId` with `entraAuthority: local`, or
  `providers.azureEndpoints`. Services can share origins but cannot reference a sibling's credentials, so only
  `origin` takes the name of a service.
  A trusted CLR plug-in with permission to read the variable can retrieve its value through
  `RetrieveEnvironmentVariableValue` or the `value` column of `environmentvariablevalue` with `Retrieve` or
  `RetrieveMultiple`. Mirage expands the secret only when sending that SDK response to the plug-in.
  Administration and ordinary table reads show `[companion secret]` for the whole secret-bearing value.
  Mirage masks credentials echoed in CLR traces, exceptions and text sent back in SDK writes.
  Prefer the generated secret. A short configured credential can also match ordinary text.
  These temporary text bindings leave the Key Vault reference requirement on Secret definitions unchanged.
- Use `passEnv` to forward selected environment variables to that service. The caller's environment takes
  precedence over the `.env` file next to the catalogue or project. Missing names are omitted. Use distinct
  names such as `SAMPLE_RELAY_ROOT` that do not also appear in `env`. Mirage rejects reserved names such as
  `PORT`, `MIRAGE_*`, `PAQVILO_*` and process loader settings. Names are checked for conflicts ignoring case.
  If a forwarded value changes, stop and restart Mirage. The launcher compares a digest of those values
  before reusing a running instance. It leaves them out of the session record.
- Mirage discards companion output by default. To keep it, set `logFile: true` on the service. Mirage then writes its
  standard output and error to `mirage/companions/<site>/<name>.log` in the state directory (`.paqvilo`). A relative path
  that ends in `.log` selects another file there. Each start begins a new file, and a file that reaches 10 MB starts
  again. `mirage start` and `mirage status` print the path, and `--json` has it in `startupPreset.companionLogs`.
  Mirage masks [secrets](#masked-values) in it; `plainEnv` keeps ordinary settings readable. The addresses and IDs that
  Mirage assigns stay readable. A service may still print other private data, so check a log before you share it.
- For startup troubleshooting, `captureStderr: true` includes up to
  five final stderr lines (1,000 characters total) from the failing service in the startup error and startup log.
  Mirage masks [secrets](#masked-values) and the addresses and IDs it assigns. The service may still print other private
  data, so enable capture only for a trusted service with safe diagnostics.
  Standard output stays private. Capture stops once the group is ready.
- After all services are ready, Mirage applies the service variables, rule flags and [operation modes](operations.md)
  together using the administration validators and one runtime reload. Unknown definitions, rule IDs and
  unavailable operation modes fail startup. For an unknown definition, rule ID or operation key, the error names the
  service, the key and close matches. A selected Solution must contain the definition of every variable. Service overrides take precedence for their lifetime. Administration edits
  to controlled values or replacement of a controlled operations map or outbound policy return HTTP 409.
  Reset, import, presets and scenario switches also return HTTP 409 if they would change a controlled setting.
  Checkpoints and state exports retain the earlier values and unrelated edits. Shutdown or startup failure stops owned children.
  If a child exits unexpectedly, Mirage stops its peers, restores the previous values and outbound policy, and
  reports `startupPreset.companionServices: stopped`. The `COMPANION_SERVICE_EXITED` diagnostic names the service, its
  exit code or signal and its log file, if it has one. Stop Mirage before restarting the profile.
- Services stop with the runtime, together with the processes they started. This also applies when a terminal closes
  (`SIGHUP`) or when the `mirage dev` or `mirage serve` command is killed. Windows gives `mirage serve` only about
  five seconds after its window is closed. Work that needs longer is cut off, so stop it with **Ctrl+C**.
- If the runtime itself is killed (`kill -9`), its services end with it, whatever program they are and whether or not they
  read their standard input. On macOS and Linux this takes at most about three seconds. A small watchdog process waits
  beside the runtime (`paqvilo-watchdog` in the process list, about 2 MB). It gives the services half a second to end by
  themselves, then sends `SIGTERM` to the process group of each and, 1.5 seconds later, `SIGKILL`. It ends with the
  runtime. If the watchdog is killed too, the next `mirage start`, `mirage dev` or `mirage stop` in the same state folder
  ends the services. Paqvilo ends a process group only when its start time or its private marker matches the record.
  Otherwise it leaves the group running, and the next start or stop reports it.
- `serviceClient: true` lets a .NET service connect to the local Dataverse API with an ordinary `ServiceClient` connection
  string. See [ServiceClient with a connection string](dataverse-api.md#serviceclient-with-a-connection-string). Startup
  fails without the local Dataverse API or a .NET SDK 10 or later.
- `outbound: loopback-only` refuses calls of a service, and of the Node.js and .NET processes it starts, to other hosts.
  See [Outbound guard](#outbound-guard).
- `stdin: pipe` tells a service at once that the runtime was killed, so that it can clean up first: its standard input
  stays open, without data, until the runtime has ended. The default is `stdin: ignore`.
- A program can [change a service for one run](../../docs/public-api.md#change-a-companion-service-for-one-run) with
  `companionOverrides`.
- If your own code calls `createSimulator`, service processes are recorded, and `logFile` is written, in the folder of
  its state file. Pass `stateDir` to select another folder; without a state file or a configuration `logFile` needs it.
  `mirage serve`, `start` and `dev` use `.paqvilo`.

#### Masked values

`[redacted]` takes the place of secrets in the log file and the captured error output of a service. Always masked are the
credentials Mirage issues, connection strings and their keys, and common forms of credentials, such as `Bearer` tokens and
passwords in URLs. A value of `passEnv` comes from your own environment, so it is always masked unless `plainEnv` names it.
A value of `env` is masked when its name sounds secret or when the value alone could be a credential. The table gives the
details, which also apply to the `devServer.env` of a [Code App](code-apps.md), whose output Mirage prints:

| Value                                                                                                                                                                                       | Masked                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `0`, `true`, `false`, `yes`, `no`, or one or two characters without a letter or digit                                                                                                       | Never                          |
| Eight or more characters in `passEnv`, or under a name that sounds secret                                                                                                                   | Wherever it occurs             |
| Fewer characters in `passEnv`, or under such a name                                                                                                                                         | Only as a whole word or number |
| In `env` under another name: fewer than six characters, a port, version, time or date, a local address with a plain path, or a common word such as `Information`, `Production` or `enabled` | Never                          |
| In `env` under another name: one word of up to 19 letters, a number of 6 to 12 digits, or any 6 or 7 characters                                                                             | Only as a whole word or number |
| Any other value                                                                                                                                                                             | Wherever it occurs             |

- A name sounds secret when it contains `key`, `secret`, `token`, `password`, `passwd`, `passphrase`, `pwd`,
  `credential`, `connection`, `signature`, `csrf`, `cookie` or `authorization`, ends in `pass`, `pw` or `psw`, as in
  `DBPSW`, or has a word such as `pw`, `sas`, `sig`, `auth`, `pin`, `otp`, `pat`, `pem` or `cert`, as in `BLOB_SAS` and
  `smtpPwFile`. The name `CODE` counts too.
- One word or number stays readable when it is also the name of a service or portal, or a part of a `command`.
- With `MODE: local` and `RETRIES: '1'`, `http://127.0.0.1:43210 on localhost, attempt 1 of 3` stays as it is. With
  `PIN: '4711'`, `pin 4711` is masked and port `14711` is not.
- Give a secret of fewer than six characters a name that sounds secret. Under a name such as `LOGIN` it stays readable.
- If a masked value is no secret, such as `BATCH_BYTES: '262144'`, list its name in `plainEnv` of the service:

  ```yaml
  companionServices:
    - name: worker
      command: [node, worker.mjs]
      port: 0
      logFile: true
      env: { QUEUE_NAME: orders-incoming, SKIP_AUTH: '1', SMTP_PW: '4711' }
      plainEnv: [QUEUE_NAME, SKIP_AUTH]
  ```

  Now `queue orders-incoming, attempt 1 of 3` is written unchanged, and `4711` stays masked. `plainEnv` takes names from
  `env` and `passEnv` of the same service, spelled as there. Any other name is refused. Your list also wins for a name or
  value that looks like a secret; the diagnostic `COMPANION_PLAIN_SECRET` then names it. A value stays masked while a
  setting that is not listed, of this or another service in the group, has the same value and is masked. The credentials
  Mirage issues and the common forms of credentials are always masked.

#### Which keys a service needs

`name` and `command` are enough for a program that listens on `PORT` and answers `/`. Add another key only when its line
applies:

| Key                                             | State it when                                                                                                         |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `cwd`                                           | the program must run in another folder than that of the configuration file                                            |
| `builds`                                        | the program is the output of a .NET project that a start must [build first](companion-builds.md)                      |
| `readinessPath`                                 | the program does not answer `/`                                                                                       |
| `readinessUrl`                                  | the program has a port of its own                                                                                     |
| `timeoutMs`                                     | the program needs more than two minutes to become ready                                                               |
| `env`, `passEnv`                                | the program needs a value                                                                                             |
| `plainEnv`                                      | a value that is no secret is masked in the log                                                                        |
| `logFile`                                       | you want to read the output later                                                                                     |
| `captureStderr`                                 | there is no `logFile`, and a failed start must show the last error lines. With `logFile` the error names the file     |
| `stdin: pipe`                                   | the program must clean up when the runtime is killed. A program that reads its input to the end waits forever with it |
| `outbound: loopback-only`                       | the service must not call other hosts. We advise it for each service that needs no real host                          |
| `admin: false`                                  | the service does not call `/_sim/api`. We advise it for each such service, which then gets no administration token    |
| `browserAccess: true`                           | pages of a portal with `confinePortalPages` call the service                                                          |
| `managedIdentity`, `entraAuthority`, `clientId` | the service signs in                                                                                                  |
| `serviceClient: true`                           | .NET code passes a connection string to `ServiceClient`                                                               |
| `rewriteFrom`, `pluginOutbound`                 | plug-ins call the real address of the service                                                                         |

Several services can share their lines with a YAML anchor:

```yaml
companionServices:
  - &local
    name: orders
    command: [node, orders.mjs]
    admin: false
    outbound: loopback-only
    logFile: true
  - <<: *local
    name: prices
    command: [node, prices.mjs]
```

#### Outbound guard

By default a companion service can call any host. Set `outbound: loopback-only` on a service to refuse calls to other hosts:

```yaml
pluginOutbound:
  rewrites:
    - { from: 'https://relay.example.test/', to: 'http://127.0.0.1:8181/' }
profiles:
  integration:
    companionServices:
      - name: worker
        command: [dotnet, bin/Worker.dll]
        port: 0
        outbound: loopback-only
```

- A call to another host fails before its name is resolved. The error names the host. Only `localhost`, `127.0.0.0/8`
  and `[::1]` are allowed.
- In Node.js, a `lookup` function that the code passes for `localhost` must return a loopback address; the connection or
  datagram is refused otherwise.
- The [rewrites of `pluginOutbound`](dataverse-plugins.md#clr-plug-in-http) apply first, then the check. Rewrites of
  the services in the profile come before the configured ones. With `entraAuthority: local`, calls to
  `https://login.microsoftonline.com/` go to the local authority. The service gets the rewrites at its start. A later
  change through the administration API does not reach it.
- The guard for .NET is a startup hook that Mirage compiles, so it needs a .NET SDK 10 or later. Without one, .NET
  processes do not start. Commands such as `dotnet run` are guarded too: they can compile, but cannot download packages.
  Run `dotnet restore` first.
- The guard allows no proxy, not even on loopback, because a proxy forwards requests to other hosts. The service does not
  get `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (upper or lower case) and `NODE_USE_ENV_PROXY`. The diagnostic
  `COMPANION_PROXY_IGNORED` names the ones it had. A Node.js child process that gets them again ignores them with a warning.
- Mirage sets `DOTNET_STARTUP_HOOKS` and `NODE_OPTIONS` in the service environment. Child processes inherit them. Values
  from the service's own `env` still run, after the guard.

What happens to each kind of call:

| Call                              | .NET                                                                                                                                                                                                             | Node.js                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Rewritten, then refused by name   | `HttpClient`, `HttpWebRequest`, `ClientWebSocket`, also after a redirect                                                                                                                                         | `fetch`, `http`, `https`. A redirect to a rewritten address is refused.                                       |
| Refused by name, without rewrites | An HTTP handler with `ActivityHeadersPropagator = null`, TCP sockets, connected UDP sockets, `Dns`                                                                                                               | `net`, `tls`, `http2`, `WebSocket`, client packages such as `undici`, `dgram`, `dns`                          |
| Not blocked, but reported         | UDP to an IP address without a connected socket, pings to an IP address, packages that declare native libraries, the start of other programs                                                                     | Native add-ons, `node:ffi`, `node:quic`, `process.binding`, the start of programs other than Node.js and .NET |
| Not seen                          | Code that speaks to a proxy on loopback over its own socket, native libraries that are loaded by code instead of declared, functions of the operating system's own libraries, `System.Net.Quic` to an IP address | Code that speaks to a proxy on loopback over its own socket                                                   |

- A lookup of the name of the machine itself stays allowed. So does a Node.js `dns.lookup` of an IP address, which needs
  no name server.
- A report is the diagnostic `COMPANION_OUTBOUND_NOT_BLOCKED` with the name of the service, once per service and text.
  `/_sim/api/diagnostics` lists it. A Node.js process also writes it to its standard error. A .NET process does not, because
  MSBuild takes such a line of the compiler for a build error; a service that builds itself also reports what MSBuild and
  the compiler could do. A report names the code or program, not the address, which the guard
  cannot see. .NET reports the start of any program once, also of one that is guarded.
- .NET wraps the refusal of a socket or a lookup in an `EventSourceException`. The inner exception and the standard error
  name the host. An asynchronous connection that is refused by its IP address can end in a `SocketException` without a
  reason; then only the standard error names the address.
- A .NET program that switches off `System.Diagnostics.Tracing.EventSource.IsSupported` has only its HTTP clients guarded.
  Then a handler with `ActivityHeadersPropagator = null` gets a refused connection to `127.0.0.1:1`, or is not guarded with
  `UseProxy = false`. The guard reports such a program.
- Node.js children and worker threads are guarded also when the code gives them an environment of their own. A .NET process
  passes the guard on through the environment, so a child that starts without it is not guarded.
- Other runtimes, .NET Framework and ahead-of-time compiled .NET programs are not guarded.

The guard protects trusted code from mistakes. It is not a sandbox. Use network isolation of the operating system when you
need a guarantee.

## Additive dataset fragments

Each startup slice can supply `tables`, `mappings`, `plugins`, `provenance`, `personaCatalog`, `personaRoles` and
`permissions`. A fragment can also name a `base` preset whose missing rows are added first. For example, a pack
can return this fragment to enrich a record and enable a rule on subsequent creates.

```js
const fragment = {
  tables: { sample_item: [{ sample_itemid: '11111111-1111-4111-8111-111111111111', sample_review: true }] },
  plugins: [{ id: 'mark-review', entity: 'sample_item', operations: ['create'], set: { sample_review: true } }],
  provenance: { seed: 42, version: 1 },
  personaCatalog: {
    version: 1,
    groups: [{ id: 'review', label: 'Review queue', hint: 'Check the assigned items.' }],
    personas: [],
  },
};
```

To add a fragment to a simulator that already runs, call
[`simulator.applyDataset(fragment)`](../../docs/public-api.md#apply-a-dataset-while-the-simulator-runs).

Select the merge behaviour in a startup profile or pass the same options to `mergeDataset` from
`paqvilo/mirage/fixtures`. In a profile, use `id` and `pack` for `sliceId` and `packId` respectively.

```js
const { state: next, report } = mergeDataset(state, fragment, {
  packId: 'sample',
  sliceId: 'review-v1',
  patchRows: true,
  groupMetadata: 'slice',
});
```

- `patchRows` defaults to `false`, and to `true` for [a dataset in a file](#datasets-in-a-file). With `true`, existing rows receive only the fields supplied in the fragment.
  The stored primary key stays intact, an explicit `null` clears a field and missing rows are inserted.
  With `false`, an existing row stays as it is. Only a row that [a dataset file](#datasets-in-a-file) added takes the columns
  that the file did not supply, from the next dataset of the startup profile that has the row.
  `report.generated[table].patched` counts patches. Base preset rows still use the additive default.
- `groupMetadata` defaults to `existing`. Select `slice` to update matching group and subgroup labels and supplied
  hints in the [persona picker](persona-catalog.md). Existing ordering, persona identities, contexts and scenarios
  keep precedence. Both merge options can be defaults in the fragment. Explicit startup or API options win.
- Each [declarative plug-in rule](dataverse-plugins.md#model-a-write) needs a non-empty string `id` and `entity`.
  Mirage validates every rule, including duplicates. An existing rule with the same ID wins. Among new rules the
  first declaration wins in slice order. `report.addedPlugins` counts rules added. Reapplying a base data preset
  discards the rules installed by the removed slices. Local rules survive unless the preset replaces `plugins`.
- `provenance.datasetSlices` records successful slice IDs in order. `provenance.datasetSliceDetails[sliceId]`
  stores `{ packId, provenance }`, any `pluginIds` contributed by the slice, its `version` and `options`, and in `added`
  the IDs of what it brought, the columns that it supplies and its values for rows that other sources have too. A start,
  `mergeDataset()` with a `sliceId` and `simulator.applyDataset()` with an `id` store the same rows and the same record, so a
  refresh of an unchanged slice changes no data. A dataset that you hold yourself has the mark `given`: its `profile`,
  `seed` and `counts` are not known, so a start does not compare them. What the option `basePreset` of `mergeDataset()`
  brings is ordinary data, not part of the slice; a base preset that the fragment names in `base` is part of it. A
  repeated ID skips the merge, preserving later local edits. Without a slice ID there is no such receipt: `mergeDataset`
  and `data generate` then only store the `provenance` of the last merge in `provenance.dataPacks[packId]`.
- To grant selected slice permissions alongside exported rules, see [dataset permissions](#dataset-permissions).

### The primary key of a table

`mappings.<table>` of a dataset, a file of captured rows or a preset states the `entitySet` and the `idColumn` of a table; so
do the Solutions and the Dataverse table reference. When a page, form, list or permission names a table that none of them
describes, Mirage guesses both from the name: the plural, and `<table>id`. Some tables have other names, such as the link
tables of the platform, so state them with the rows.

- A statement takes the place of a guess, whichever came first. A guess never changes a statement. This holds at a
  start, for a refresh, and for `mergeDataset()` and `applyDataset()`. A name column works the same way.
- Two sources that state different keys are refused with `DATASET_KEY_CONFLICT`, and two that state different entity sets
  with `DATASET_ENTITY_SET_CONFLICT`. The message names both sources. Of the other parts of a mapping the first stays. A
  mapping that you edited in `/_sim/` also stays and is not compared.
- This also holds for a mapping that a preset or the project gave the kept state, when a Solution states another key or
  entity set later: the start, or the reload, is refused. When the mapping in the state is the wrong one, correct where it
  comes from and start with a new state.
- A preset, from a pack or saved in the state, is compared with the Solutions when it is applied. A saved preset that
  differs is kept as it is, so the site starts without it.
- The `LogicalCollectionName` of a Solution table without an `EntitySetName` counts as a guess: some tables have another
  entity set.
- Rows that were stored by the guessed key, and do not have the stated one, are refused with the same code: nothing says
  which ID they have in the other column. State the key where these rows come from too, then start with a new state or remove
  the rows. A refresh of the dataset that the rows came from replaces them.
- `data scaffold` follows the same rule, before the first start and after it: it writes no rows into a link table whose key is
  only a guess, and refuses a state whose key for a table differs from the one of its rows ([offline data](#generate-data-offline)).

### Temporary datasets

Startup profiles that use the same state share its data: a start adds the datasets that its profile names and keeps those
of other profiles. Launch settings such as `providers` and `companionServices` are not part of the state, so a rule or row
that needs them stays after a change of profile without them. Give such a dataset `temporary: true`:

```yaml
profiles:
  team: { preset: core, datasets: [common] }
  calls:
    preset: core
    datasets: [common, { id: calls, pack: sample, temporary: true }]
    providers: { azureEndpoints: true }
```

The next start on the same state that does not name the dataset, also one without a profile, takes back its rows,
plug-in rules, table permissions, web roles, personas and table mappings. A table then has the mapping that the sources
and the other datasets give it. Only when rows are still stored by the primary key of the dataset, and nobody else states that
key, the key stays, because these rows have no other ID. The warning `DATASET_KEY_KEPT` names it. Until you delete these rows, a
dataset with another key is refused with `DATASET_KEY_CONFLICT`. `startupPreset.takenBackDatasets` lists its ID, and the
diagnostic `DATASET_TAKEN_BACK` counts the rows. A start that names the dataset again adds it again.

- Your changes of other rows stay. A row or rule of the dataset that changed after it was added stays too, and so does a
  row that other data refers to. It does not matter which columns the dataset gave the row, or whether another dataset wrote
  over them. The start names them once, with the warning `DATASET_ROWS_KEPT`. From then on they are ordinary data of the
  state.
- Days that [`time.asOf`](time.md) adds to the dates of a row are not a change of it.
- The definition of a table that nobody else describes stays as long as it has rows that stayed. Rows that were there before
  any dataset described the table do not count, nor do those of a dataset that gives only rows: a new state has them without a
  definition too.
- A temporary dataset only adds data: `patchRows: true` and `groupMetadata: slice` are refused with it, because Mirage
  could not restore what they replaced. For the same reason a temporary [dataset in a file](#datasets-in-a-file) does not
  write into rows that the state already has: those keep their values, and only its other rows are added.
- The option counts from the time the dataset is applied. For one that the state has already, the start reports
  `DATASET_DRIFT`; `--refresh-dataset ID` applies it again as a temporary one.
- In a shared organization a dataset stays while the profile of any of its sites names it.

`startupPreset.otherDatasets` lists the datasets in the state that are not temporary and that the start does not name. To
keep two profiles apart altogether, give each its own state file with `--state`.

### Changed packs and kept state

With `presetMode: bootstrap` the state outlives the pack version that seeded it. Rules and data are treated differently:

- **Rules of the startup preset follow the loaded pack.** On each start Mirage takes over changed, added and removed
  pack rules before it checks the state. Rules you added stay. A pack rule you switched off stays off, and one you
  deleted stays deleted. A pack rule you edited keeps your edit; Mirage warns when the pack also changed that rule.
- **Data and slice rules stay as they were applied.** Mirage compares each applied dataset with the loaded pack and the
  startup profile, and warns when the version or an option (`profile`, `seed`, `counts`, `patchRows`,
  `groupMetadata`, `temporary`) differs. Without a version, only the options are compared.
- **Data of a preset stays as it was applied.** Mirage records the `version` of each applied preset under
  `provenance.presetVersions` in the state and warns when the loaded pack has another one. A preset without a version,
  or a state that recorded none, is not compared. On a site a preset replaces all data, so only the last one counts. A
  runtime without a portal replaces only the tables that the preset has, and compares every preset whose rows can remain.

The warnings appear in the startup output, `paqvilo mirage status`, `paqvilo mirage preflight` (with the same
`--profile` and `--state` as the start; without `--state`, both use the default state file of the selected site) and on
the **Data packs** page of `/_sim/`. `startupPreset.drift` lists them in JSON output.

| Code                          | Meaning                                                                          |
| ----------------------------- | -------------------------------------------------------------------------------- |
| `DATASET_DRIFT`               | The pack or the profile defines an applied dataset differently.                  |
| `DATASET_KEY_KEPT`            | Rows are still stored by the primary key of a temporary dataset, so it stays.    |
| `DATASET_ROWS_KEPT`           | Changed or needed rows or rules of a temporary dataset stayed in the state.      |
| `DATASET_TAKEN_BACK`          | Information: this start took back a [temporary dataset](#temporary-datasets).    |
| `DATASET_VERSION_UNAVAILABLE` | The current version could not be read, for example because a generator failed.   |
| `PRESET_DRIFT`                | The pack has another version of a preset that seeded the state.                  |
| `PRESET_VERSION_UNAVAILABLE`  | That preset is not registered any more, or its version could not be read.        |
| `PACK_RULES_DRIFT`            | Local edits keep rules that the pack changed.                                    |
| `PACK_RULES_FOLLOWED`         | Information: this start took over changed pack rules.                            |
| `PACK_RULES_NOT_INSTALLED`    | No preset installed rules in the state, and the startup preset has some now.     |
| `PACK_RULES_UNAVAILABLE`      | The preset that installed the rules is not registered, so they stay as they are. |

Data is not replaced until you ask for it:

```sh
paqvilo mirage start --site my-site --refresh-dataset review-v1   # one dataset; repeat the option for more
paqvilo mirage start --site my-site --refresh-rules               # the rules of the startup preset
paqvilo mirage start --site my-site --preset base --preset-mode always  # the data of a preset, once
```

A preset is applied as a whole: your edits of its tables are lost. Applying it in `/_sim/` or resetting the state there
does the same on a running site. Each of them records the version of the pack and ends the warning.

A dataset refresh takes back the rows, rules, permissions, memberships and personas that the slice added, including your
edits of them, and applies the slice again. Other data stays. A row that other data still refers to also stays, and the
report names it under `keptRows`. A refresh that fails changes nothing.

The refresh also works the table mappings out again, as a new state does with the same datasets in the same order. What the
dataset no longer says about a table goes, and the definition of the other datasets and the sources is there instead. A new
primary key is refused with `DATASET_KEY_CONFLICT` when another dataset states a different one, also when that one comes later,
and a new entity set with `DATASET_ENTITY_SET_CONFLICT`.
To change the key in several datasets, refresh them in one start: repeat `--refresh-dataset`. Rows of the other datasets must
still have the key and match the columns. A row that you added keeps the former key, until you delete it. A row of a dataset
file keeps the columns that only the project added, also with a new key, when the file still has a row with the same ID.

**A kept state has the rows of a new one.** The state records what each dataset supplies, and the order of the datasets in the
startup profile decides which one wins. So when you add, move, refresh or take back a dataset, every row that several datasets
have is worked out again: it gets the values that a new state of the same profile has, except for what you changed in other
columns. A row that you deleted stays deleted until you refresh a dataset that has it, and then it has the columns of all of
them. Only a row that changed gets a new version. A dataset that the profile does not name keeps its place among the others.
A preset that has no rows, only permissions or rules, leaves the datasets and their additive permissions.

A row that another dataset hid can come to light in this way. Its values are then checked as in a new state: a lookup without
a target, a repeated alternate key and a value that does not match the columns refuse the start or the refresh, with the
[same codes](#dataset-errors), and the state stays as it was. A lookup to a row of a dataset that you deleted yourself is
no reason to refuse.

The same order decides when several datasets have a rule, a table permission, a persona or another catalogue entry with the same
ID: what the state has without a dataset wins, then the first dataset of the profile. When that dataset drops the entry, the
next one supplies it. Your changes of an entry stay until you refresh a dataset that has it, or another dataset supplies it.

A start that is refused, for example because of an unknown operation in the startup profile, leaves the state file as it
was: your edits of rules and datasets are still there. That includes pack DATA files (`simulation`) and the sites of a
shared organization: when a second site is refused, what the first one saved is taken back.

Restart after editing a pack file: a running Mirage keeps the pack it loaded, so `start` refuses these options while one
runs.

The running site offers the same: `GET /_sim/api/datasets`, `POST /_sim/api/datasets/<id>/refresh`,
`GET /_sim/api/pack-rules` and `POST /_sim/api/pack-rules/refresh`. Writes need the `x-sim-csrf` header.
`createSimulator` takes `refreshDatasets: ['review-v1']` and `refreshRules: true`.

A saved rule that the loaded pack can no longer run, for example because its expression operator is gone, stops the
start with `STATE_RULE_UNLOADABLE`. The error names the state file, the rule, its pack and the option that replaces it.
`--preset-mode always` does not check rules that it replaces.

Two declarations keep these checks fast. Put `plugins` and `version` beside `load` or `createOwned` in a lazy preset, and
Mirage reads them without generating the preset. They then replace those of the generated body. Without them, each start
on a kept state that holds rules, or that recorded a version, runs `load` or `createOwned` once more to compare them;
rows given to `records.table()` as an iterable are not generated for that. Put a `version` on the dataset function
(`Object.assign(generate, { version: 2 })`) or on `profiles[name]`, and Mirage does not run the generator to learn its
version. `mirage preflight` compares a kept state in the same way. Otherwise the offline reports generate no preset or
dataset ([what preflight reads of a preset](capabilities-and-preflight.md)).

### Dataset errors

Selecting or merging a dataset fails before any data changes. `error.code` identifies the cause:

| Code                          | Meaning                                                                                                                                                                                                              |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATASET_PACK_UNKNOWN`        | The named pack is not registered. The message lists the registered packs.                                                                                                                                            |
| `DATASET_SLICE_UNKNOWN`       | No pack, or not the named pack, provides the slice. The message lists the slices and profiles on offer.                                                                                                              |
| `DATASET_PROFILE_UNKNOWN`     | The pack's `profiles` do not include the requested profile. The message lists them.                                                                                                                                  |
| `DATASET_PACK_AMBIGUOUS`      | Several packs provide the slice. Name one in the startup profile.                                                                                                                                                    |
| `DATASET_KEY_MISSING`         | A row has no primary key. The message gives its position in the supplied rows, counted from 0.                                                                                                                       |
| `DATASET_KEY_CONFLICT`        | Two sources state different primary keys for a table, or stored or scaffolded rows lack the stated one. The message names both ([the primary key of a table](#the-primary-key-of-a-table)).                          |
| `DATASET_ENTITY_SET_CONFLICT` | Two sources state different entity sets for a table. The message names both ([the primary key of a table](#the-primary-key-of-a-table)).                                                                             |
| `DATASET_LOOKUP_UNRESOLVED`   | A lookup has no target row. The message prints `table(id).field -> target(value)` and the row position.                                                                                                              |
| `DATASET_SCHEMA_VIOLATION`    | A value does not match the imported columns or choices. The message gives the first row of each problem.                                                                                                             |
| `DATASET_SLICE_CONFLICT`      | The slice ID was already used by another pack or website, or two of its permissions share an ID.                                                                                                                     |
| `DATASET_MEMBERSHIP_INVALID`  | `personaRoles` is malformed, or names a contact that is missing or inactive.                                                                                                                                         |
| `DATASET_INVALID`             | Any other malformed fragment or `mergeDataset()` argument, such as an invalid rule, an unknown option or a function in a row (`error.details.path` names the value). Checks with a code of their own keep that code. |

### Datasets in a file

A dataset of a startup profile can name a JSON file instead of a pack: `{ id: regions, file: ./data/regions.json }`. The
file holds one fragment with `mappings` and `tables`, and its version follows from its rows. The setting `hostedData` writes
such files from a hosted site; see [rows from the hosted site](hosted-data.md).

The rows of a file belong to it. Applying it writes its columns into rows that exist already, unless the item says
`patchRows: false` or [`temporary: true`](#temporary-datasets). A refresh writes them again and keeps columns that only the project added. A column that the
file no longer has returns to the value under it, such as that of a preset, or is removed, as a new version of the row; so
do the columns of a preset's row that the file no longer names. `updated` in its report
counts these rows by table.

A later dataset of the profile fills a row that a file added: it writes the columns that the file does not have, also without
`patchRows: true`. The columns of the file win, and a `null` of the file counts as a value. Every other row that exists is
left as it is. The [table of who wins](hosted-data.md#rows-that-a-later-dataset-has-too) has each combination. Where
`temporary: true`, or `patchRows: false` of the file, does not allow that, columns without a value are reported as
`DATASET_COLUMNS_LOST`.

A preset that supplies a column of such a row is reported as `DATASET_ROW_COLLISION`; see
[where to add to a row](hosted-data.md#add-to-a-row-of-the-hosted-site).

## Dates that stay fresh

Demo data gets old: a request that was due tomorrow is two months late. Write dates that count from the time the row is
stored, or tell Mirage the date your data was written for. Both use the [server time](time.md).

### Relative dates

In a preset or a dataset a date column can hold `{ $time: <when> }`:

```js
const tables = {
  x_request: [
    {
      x_requestid: '11111111-1111-4111-8111-111111111111',
      createdon: { $time: '-1h' },
      x_duedate: { $time: '-3bd' },
      x_visit: { $time: 'startOfDay +9h' },
    },
  ],
};
```

Mirage replaces the value once, when it stores the row. The [time guide](time.md) lists what `<when>` can be. The date gets
the form of its column: a date for a date-only column, the wall clock of the zone for a time-zone-independent column. A text
that is no time, or a column that holds no dates, stops the start and names the table, column and row. Data files that a
pack owns do not support `$time`.

### Data that was written for a date

A pack can declare `time`:

```js
export default {
  id: 'contoso',
  // ...
  time: {
    asOf: '2026-11-30',
    exclude: ['x_contract.x_signedon'],
    situations: {
      overdue: { records: [{ tables: ['x_request'], columns: ['x_duedate'], shift: '-14d' }] },
    },
  },
};
```

With `asOf` the dates of the pack's rows move by the days between that date and today. A request due two days after
`asOf` is always due in two days. The time of day stays, also when the clocks change.

| `asOf`                                   | When the dates move                                          |
| ---------------------------------------- | ------------------------------------------------------------ |
| `'2026-11-30'`                           | When the rows are stored, and at each start on a later day   |
| `{ date: '2026-11-30', apply: 'seed' }`  | Once, when the rows are stored                               |
| `{ date: '2026-11-30', apply: 'never' }` | Never. Use it in the settings to switch off what a pack says |

- Each start works the dates out from the values that the pack wrote, so they never add up and never drift.
- A row that somebody changed after it was stored keeps its dates from then on. Rows that you created do not move.
- A date that [a dataset file](#datasets-in-a-file) or a later dataset wrote over stands still, and the other dates of the row
  move on. When the file drops that date, the value of the pack returns as it was when the dataset was applied, and moves
  again after you refresh the pack's dataset or apply its preset.
- `{ $time: … }` values count from the day the row was stored and move on from there. So does the creation date of a row
  that the pack gives none.
- Birth dates and similar (`birth`, `anniversary`, `deceased`, `dob` in the name), columns that the platform calculates,
  platform tables and everything in `exclude` stay. Write `column` or `table.column` in `exclude`.
- A date that would leave the range the platform stores, such as `9999-12-31`, stays.
- Rows in data files that a pack owns stay, because a start never rewrites the files of your project.
- When the server time changes while Mirage runs, the rows follow at the next start.
- Applying the preset or refreshing the dataset again starts from the values of the pack.

`mirage.time.asOf` in the settings replaces the `asOf` of every pack. For `asOf`, the `exclude` list of a pack counts for its
own rows and the one of the settings for all. For the [moves you make](time.md), all lists count. A state that was
seeded before `asOf` was set does not move: apply the preset again, refresh the dataset or reset the state. The same is
true for a state file from `paqvilo mirage data generate`, whose `$time` values are fixed when the file is written.

`situations` are named moves for `paqvilo mirage time apply <name>`. A situation in the settings replaces one of the same
name from a pack.

## Dataset permissions

A preset with `permissionSource: exported` normally uses only the portal's exported grants. The local rules that it
lists count when you switch the grant source to `configured`, together with copies of the exported grants. To add the local
rules declared by a particular fragment, set `additivePermissions: true` on its startup profile entry.

```yaml
profiles:
  review:
    preset: core
    datasets:
      - { id: common, pack: sample }
      - { id: reviewers, pack: sample, additivePermissions: true }
```

In this example, only the `reviewers` fragment's `permissions` join the exported rules. Configured rules from
`core`, the fragment's base preset and `common` stay inactive. The normal permission mode, role and row scope
checks apply. For each applied dataset whose own rules stay inactive this way, `/_sim/` → Diagnostics lists the finding
`DATASET_PERMISSIONS_INACTIVE` (information) with the dataset and the number of its rules. It goes away when the grant
source counts them. Rules of the startup preset are not reported. Each grant needs a unique local string `id` and an `entity`. Mirage rejects imported grants and
conflicting IDs. Edit these grants in the pack.

For a direct merge, use `mergeDataset(state, fragment, { sliceId: 'reviewers', portal, additivePermissions: true })`.
Pass the imported `portal` to bind the rules to its website. A shared organization ignores unbound grants and
keeps each website's rules separate, even when the order of the listeners changes. Use distinct slice IDs across
websites. To opt in after a slice was already applied without grants, give it a new ID. Grants persist across
reloads, restarts and profile changes. Applying a preset that replaces the tables
or permissions clears the grants and slice receipts so the selected datasets can be applied again.

## Generate data offline

```sh
paqvilo mirage data scaffold --source ./portal-export --solution-root ./solutions/Core --profile smoke --state .paqvilo/state.json
paqvilo mirage data generate --pack customer-demo --pack-module ./pack/pack.mjs --profile deep --state .paqvilo/state.json
```

`data generate` needs a pack with a `dataset` function, here `./pack/pack.mjs`:

```js
export default {
  id: 'customer-demo',
  name: 'Customer demo',
  description: 'Invented local records for this project',
  matches: ({ portal }) => portal?.website?.name === 'Customer portal',
  presets: () => ({}),
  dataset: ({ counts }) => ({
    mappings: { sample_item: { entitySet: 'sample_items', idColumn: 'sample_itemid' } },
    tables: {
      sample_item: Array.from({ length: counts.items ?? 2 }, (_, index) => ({
        sample_itemid: `11111111-1111-4111-8111-${String(index + 1).padStart(12, '0')}`,
        sample_name: `Item ${index + 1}`,
      })),
    },
  }),
};
```

The fixed IDs make a repeated run find its own rows. Add `--count items=20` for more of them.

`data scaffold` needs no pack. `smoke` (the default) creates minimal rows and `dev` fills writable columns from
metadata. `--rows N` sets the rows per table. The same seed, metadata, portal and datasets give the same IDs and links.

When creating a state for a catalogue site, the scaffold first applies the local `hostedData` files that a start without
a profile would use. It skips missing files and entries with `atStart: false`. On an existing state it uses the datasets
already applied and leaves existing rows alone. Start Mirage to apply a new file to that state. Lookups on new rows
cycle through active rows from permanent datasets in stored order, falling back to generated rows when no such target
is available. A new seed generates another set of rows if you want to keep those made before the dataset was available.

The scaffold's `report` lists rows per table, generated memberships and `unresolvedRequiredLookups` (required lookups
it could not fill). Tables without Solution metadata are listed under `referencedWithoutMetadata` and get no rows.
Link tables of a many-to-many relationship
whose primary key no Solution states are listed under `linkTablesWithoutKey` and get no rows either, so a dataset can
state [the key](#the-primary-key-of-a-table) before or after the scaffold. Another link table links the rows generated for the
two tables of its relationship, and gets none when one of them has none. The rows of every other table are stored by the key of the
Solution metadata or the table reference, else by `<table>id`. A state in which the table has another key is refused with
`DATASET_KEY_CONFLICT`, and nothing is written. This check includes mappings that you edited in `/_sim/`.
The portal and Solution roots resolve as for `mirage serve`: `--source`, a `--project` portal (its own roots),
or the catalogue site (`--site`, else the catalogue's default site); roots come from `--solution-root`, else the site's
`mirage.solutionRoots`, else unpacked Solutions discovered next to the portal.

`data generate` loads packs from `--pack-module`, the `--project` file's `dataPacks` and, with `--config` or `--site`,
the catalogue site's `dataPacks` (`--config` alone selects the default site). It calls the pack's
`dataset({ profile, seed, counts, portal, metadata, records })` (`--profile` is optional and defaults to `deep`; a name outside
the pack's `profiles` fails) and merges the returned fragment into a copy of `--state`, written to `--out` (default: `--state`);
`scaffold` writes its state the same way. Repeatable `--count NAME=N` passes validated non-negative integers as
`counts`, whose names and meaning belong to your pack. `--rows` belongs to `scaffold`; `--pack`, `--pack-module`,
`--count` and `--materialize-persona-memberships` belong to `generate`; a misplaced option fails. A single-value option
given twice fails (`--state may be given only once`).

`portal` and `metadata` come from the selected source: a `--project` portal, a catalogue site or `--source` with
`--solution-root`. A standalone site or project supplies `metadata` only. Both are undefined when the command names no
source, so a generator that needs them should say so.

Additive generation leaves memberships and the configured identity unchanged. A dataset fragment may declare
`personaRoles: [{ contactId, roles }]`; apply them with `data generate --materialize-persona-memberships` (the portal
resolves as for `data scaffold`), or with
`mergeDataset(state, fragment, { materializePersonaMemberships: true, portal })`, where `portal` is an `importPortal()`
result. Roles resolve exactly against active web roles of that export, and each contact must be supplied by the fragment
(or its base preset) and be active in the merged data; otherwise nothing is written. Only the fragment's memberships are
appended, deduplicated by contact and role (`addedMemberships` counts them; repeating adds zero). Base-preset
descriptors are not materialized. A merge with a `sliceId` and a `portal` does this without the option, as a start does.

Fragments and base presets are objects with object `mappings`, arrays of row objects per table and an optional array of
permission objects; malformed shapes and extra positional arguments fail before state changes. Primary-key overlap and
lookups use the Dataverse GUID comparison (case and braces ignored). Existing rows keep their local values unless
the fragment opts into [field patches](#additive-dataset-fragments). Membership
resolution uses the configured contact ID column (default `contactid`).

## Endpoints, operators and shell conventions

`endpoints` are pack HTTP routes validated under the local `/__sim/` namespace; they cannot replace live provider
authorization. `expressionOperators` extend declarative backend rules. `shell` declares project banner conventions
(`footerLogoClass`, `headerNotificationQuery`). Operators and shell conventions are registered per runtime, only for the
packs that matched its portal (`discoverPacks` returns them as `packs.registries`; a host scopes lookups with
`runWithPackRegistries(packs.registries, fn)` from `lib/extensions.mjs`). The same footer class, notification query or
operator name from two matched packs is an error.

Endpoint handlers and expression operators receive the same `storeScope` object for the lifetime of a store.
Use it as a `WeakMap` key to share temporary data between calls. Portals sharing a store share the key. Independent
stores and restarts get different keys, even when they load the same pack module. The key is an empty frozen object.
The pack must still bound its data and check which visitor may use it.

Direct imports of `registerExpressionOperators` and `registerShellConventions` from `paqvilo/mirage/lib/extensions.mjs`
register process-wide for the life of the process and are visible in every runtime; a pack's own operator wins over such
a registration with the same name, and two such registrations cannot claim one operator. They have no per-runtime
disposal, so use pack exports.

`shell.headerNotificationQuery` names a web template that owns all audience and visibility rules and returns
`{ "notifications": [{ "notificationText": "Local notice", "severity": "info", "visible": true }] }`. Severity is
`success`, `danger`, `warning` or `info`; only visible rows count. Text is bounded plain text, HTML-escaped. The page
lists the first 100 visible rows and the badge counts all of them; `HEADER_NOTIFICATION_LIMIT` states how many are not
listed. Invalid rows produce `HEADER_NOTIFICATION_QUERY_INVALID` and are omitted. The query renders only for a signed-in visitor and
only when the site's shell profile (from `mirage capture-shell`) observed the header notifications; without a matching
template in the export the page reports `HEADER_NOTIFICATION_QUERY_MISSING`.

### Authenticated local endpoint writes

An endpoint gains write capabilities with a `writes` declaration and mutation methods only:

```js
{
  id: 'update-item',
  methods: ['POST'],
  pattern: /^\/__sim\/update-item$/,
  writes: ({ body }) => [{ entity: 'x_item', operation: 'update', id: body.id, ifMatch: body.etag }],
  handle: ({ body, transaction }) => transaction(async (records) => {
    const row = await records.update('x_item', body.id, { x_name: body.name });
    return { id: row.x_itemid };
  }),
}
```

- The request must come from a signed-in portal visitor with the portal's `__RequestVerificationToken` header; anonymous
  (401 `AuthenticationRequired`), wrong-token (403) and live-provider (409 `LocalRuntimeRequired`) requests are refused
  before the handler. Refusals answer JSON `{ "error": { "code", "message" } }`.
- `writes({ body, match, identity })` returns 1 to 100 targets: `entity`, `operation` (`create`, `update`, `delete`),
  `id` for update and delete, optional `ifMatch` / `ifNoneMatch`, and `values` to preauthorize a scoped create. Every
  target is permission-checked first; undeclared targets are refused. Elastic and virtual tables are refused because
  their commits cannot join this transaction.
- The handler receives `body`, `url`, `match`, `identity`, `storeScope`, `read`, `error` and one `transaction(work)` call, and no raw
  response writer. Inside `work`, `records.create(entity, values)`, `update(entity, id, values)`, `remove(entity, id)`
  and the permission-scoped `read(entity, id)` share one transaction that keeps authorization, field security, plug-ins,
  audit stamps, events and concurrency checks. Mutators return only the primary key (`{ x_itemid }`); use `read` for row
  data. Capabilities expire when `work` ends. Any failed operation rolls back the whole unit, even if the handler
  catches it. The JSON result is sent only after commit.
- Limits: 8 MiB payload, 1 MiB result and 1 MiB receipt, 100 CRUD operations per unit.
- An optional `Idempotency-Key` (1 to 128 letters, digits, `_`, `.`, `-`) identifies a request per runtime, pack,
  endpoint and contact. A repeat with the same method, path, query and body returns the committed result after current
  permission checks; different input answers 409 (`Idempotency key was used for another request.`). The latest 128
  receipts persist with local state. Nothing retries a pack mutation automatically.

## Operation providers

These optional exports are explicit trust decisions. Mirage checks the exported operation and its web roles before
calling a handler, and HTTP writes require the portal verification token. [Operations](operations.md) inventories
exported server logic and flows and offers placeholders, JSON mocks and exported-code opt-in without any pack.

```js
serverLogics: {
  'sample-estimate': ({ runExportedServerLogic }) => runExportedServerLogic(),
},
cloudFlows: {
  'Sample request': ({ runExportedCloudFlow }) => runExportedCloudFlow(),
},
```

- `runExportedServerLogic()` runs the trusted exported JavaScript in a worker with time and memory limits, with
  invocation context, site settings, user information and permission-scoped local Dataverse helpers. Writes need a
  verified HTTP write request; Liquid `serverlogic` calls are read-only and return `success`, `status_code`, `data` and
  `raw_result`. It reaches custom APIs, cloud flows and loopback HTTP services through the
  [server logic bridges](operations.md#execution-boundary); any other host or connector needs a project handler. The
  worker limits resources; it is not a sandbox for untrusted code. It has 32 MB of memory. It does not load the preloads
  of the process (`--import`, `--require` or `NODE_OPTIONS`), except under the Node.js permission model.
- `runExportedCloudFlow()` interprets supported request flows and activated Dataverse row triggers. Unsupported
  connectors, expressions and settings need project handlers or per-action mocks; see [operations](operations.md).

Flow identities, connectors and HTTP fixtures ([connections and connectors](operations.md#connections-and-connectors)):

```js
flowIdentities: {
  // Per-flow override keyed by the exported workflow id; wins over a connection principal.
  '77777777-7777-4777-8777-777777777777': { userId: '10000000-0000-4000-8000-000000000001', evidence: 'Invented flow owner', grants: [{ entity: 'x_item', operations: ['read', 'create'] }] },
},
connectionPrincipals: {
  // Same descriptor shape, named for a project connection's principal.
  'flow-service': { userId: '10000000-0000-4000-8000-000000000002', evidence: 'Invented connection owner', grants: [{ entity: 'x_item', operations: ['read'] }] },
},
connectors: {
  // Served by the provider pack:<pack id>; the result is { statusCode, headers?, body, nextLink? }.
  x_inventory: { operations: { ListItems: async (request, context) => ({ statusCode: 200, body: { value: [] } }) } },
},
httpFixtures: [
  // Answers Http actions bound to the fixture provider; no network.
  { id: 'stock', method: 'GET', url: /^https:\/\/api\.example\.test\/stock\/\d+$/, respond: async request => ({ status: 200, body: { url: request.url } }) },
],
```

A backend descriptor needs a GUID `userId`, non-empty `evidence` and explicit `grants` of
`{ entity, operations, predicate? }`, with optional `bulkTables`. The operations are `read`, `create`, `update`, `delete`,
`associate`, `disassociate`, `assign` and `share`; a message has `{ message, operations: ['execute'] }`. A lookup bind needs
`read` on the table of the bound row, and the parties of an activity need no grant of their own. A `flowIdentities` entry can instead name a local user with
`{ objectId }`; the flow then has [the roles of that user](operations.md#connections-and-connectors). A connector function receives
`{ connectorId, operationId, parameters, nextLink? }` and a context with `caller`, `principal`, `correlationId`,
`actionPath`, `settings`, `timeoutMs` and `outbox`. When the runtime has an outbox, `context.outbox.capture(entry)`
records what a messaging stand-in would send (for example `{ channel: 'outlook', to, subject, body }`) as a capture-only
entry with the call's correlation and source `{ kind: 'connector', id: '<connectorId>/<operationId>' }`; nothing is
sent. Without an outbox it is `null`. Pack connectors cannot use the `http`, Dataverse or `flow` connector ids
(`flow` is reserved for child flows). Fixture URL patterns are regular expressions without the `g` or `y` flag, matched
after connection rewrites; the first match answers.

`connectorDefinitions: { shared_example: definition }` registers captured Swagger 2.0 documents keyed by connector id
(the last segment of its API id); register the document itself, not its PAC response. Calls resolve by operation ID or,
in the connector runtime API, an exact method and path template. Definitions are snapshotted at startup; duplicate
definitions, duplicate operation IDs and parameters sharing a name across locations are rejected. Local references and
percent-encoded JSON pointers resolve; external references are not fetched. Before a provider runs, calls are checked
for required parameters, types, `enum`, required and additional properties, string length and pattern (lengths in
Unicode characters), numeric bounds, array size and items, object property counts and `allOf`. `oneOf`, `anyOf`, `not`,
`patternProperties`, `dependencies`, `uniqueItems: true`, `multipleOf`, malformed constraints, unresolved references and
unknown operations fail with `OperationUnsupported`; other keywords and response schemas are not validated. Flattened
flow body properties (`body/property`) are accepted, but not mixed with a direct body or overlapping paths. A definition
without an implementation answers 501 `ConnectorNotSimulated` to code apps. Definitions supply no behaviour, credentials
or network access.

### Plug-ins

`pluginSteps: { '<exported-step-id>': synchronousHandler }` models an imported Dataverse plug-in step without running
its assembly. `pluginTypes: { '<Namespace.TypeName>': synchronousHandler }` covers every step of a plug-in type,
including steps registered through the Dataverse API (see
[project extensions](../../docs/project-extensions.md#plug-in-type-handlers)). Both receive the operation's
`sharedVariables` (a `pluginTypes` handler also as `context.SharedVariables`) and an organization `service` that writes
other rows; on an asynchronous step those writes land after commit, from the step's System Job. Create checks the
table-level grant
before pack handlers run; stages 10 and 20 run before declarative rules, and row-scoped Create permission is checked
before stage 40, so rules may establish the parent link, or after a synchronous stage 40 step when only that step's
writes can meet it. See
[plug-in contracts and rollback](dataverse-plugins.md#model-a-write).

A declarative rule (`plugins` entry of a preset or state) that stands in for registered steps names them in
`pluginSteps: ['<step-id>', ...]` (lowercase GUIDs without braces, or [names](operations.md#name-a-plug-in-step) such as
`Contoso.Orders.StampOrder/Create/x_order`). On each evaluation the rule is skipped while every
listed step is enabled, supported and in a mode other than placeholder or disabled (pack handler, original CLR, mock or
web hook), so the rule and the step it models never both run. A step whose mode
[depends on the record](operations.md#choose-the-mode-of-a-step-by-record) answers for the record of the write. The rule applies when any listed step is a placeholder,
disabled, unsupported or not registered, and without an organization. A `/_sim/` mode choice takes effect on the next
write; reapplying the preset is not needed. The skipped evaluation's `rule` trace event and `plugin` log line carry
`reason: 'pluginStepsExecuting'` and the step ids.

A rule's `secondary` list writes other rows once the rule applied: `{ entity, operation, match, set }` with `create`,
`update` or `delete`. A row that it creates or updates gets the system columns of a direct write by the same user:
`createdon`, `modifiedon`, the state and its default status reason, and with a local organization also the creator, modifier,
owner and row version. What `set` names wins: a `createdon` or `ownerid` there is kept. The link rows of a many-to-many
relationship have no system columns.

An owner that a rule names, in `set` or `defaults` for its own row or in `set` of a `secondary` entry, brings the owning
user or team and the owning business unit with it, unless the rule writes those columns too. Name it as
`{ id, logical_name }` with `systemuser` or `team`. An owner that the local organization does not know stays as written,
and the row then keeps no owning user, team or business unit of another owner.

Two operations write a file or image column of the rows `match` names:

```js
secondary: [
  {
    entity: 'contoso_report',
    operation: 'uploadFile',
    match: { contoso_reportid: '$record.contoso_reportid' },
    column: 'contoso_document',
    fileName: { op: 'concat', args: ['$record.contoso_name', '.txt'] },
    content: { op: 'concat', args: ['Report for ', '$record.contoso_name'] },
    contentType: 'text/plain',
  },
];
```

`content` is text (UTF-8); `contentBase64` takes bytes instead. `deleteFile` takes `entity`, `match` and `column` and
clears the column. An upload passes the size, extension and image checks of a Web API upload and rolls back with the
write. Like every secondary action it runs as the platform: no table permission, security role or column security
applies, and it starts no plug-in step or flow. A rule has no download: only a
[JavaScript handler](dataverse-plugins.md#model-a-write) can use the bytes of a file.

Standard PCF controls come from Solution manifests, not packs; see [code components](code-components.md).

#### Values of a rule

`values` holds what a rule works out once and uses in several places. Do not add a helper column to the row for it: that
column is stored, every reader sees it, and it is not in the schema.

```js
{
  id: 'request-lines',
  entity: 'contoso_request',
  operations: ['create'],
  values: {
    products: { op: 'findMany', args: ['contoso_product'], match: { contoso_group: '$record.contoso_group' } },
    count: { op: 'length', args: ['$values.products'] },
  },
  set: { contoso_linecount: '$values.count' },
  secondary: [
    {
      foreach: '$values.products',
      entity: 'contoso_line',
      operation: 'create',
      set: { contoso_name: { op: 'concat', args: ['$item.contoso_name', ' of ', '$values.count'] } },
    },
  ],
}
```

- Each entry is a name (letters, digits and `_`) and an expression. `$values.<name>` reads it in `defaults`, `set` and
  `secondary` (`foreach`, `match`, `set` and the file keys). An operator of a pack finds the values in `context.values`.
- They are worked out in the order written, once per write that the rule applies to: after `when`, before `defaults` and
  `set`. A later value can read an earlier one. A [delayed rule](#delayed-rules) works them out when its job runs.
- They belong to that one evaluation. No other rule reads them, and they are in no table, state file or trace, so
  `schemaViolations` never sees them. `when` and `validate` read the row only.

#### Rule keys

Mirage reads these keys of a rule:

| Place                                                      | Keys                                                                                                                                                           |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rule                                                       | `id`, `name`, `description`, `entity`, `enabled`, `operations`, `when`, `validate`, `values`, `defaults`, `set`, `secondary`, `pluginSteps`, `after`           |
| `after`                                                    | `delayMs`                                                                                                                                                      |
| Entry of `validate`                                        | `field`, `required`, `pattern`, `min`, `max`, `oneOf`, `assert`, `unique`, `message`, `innerCode`                                                              |
| Entry of `secondary`                                       | `entity`, `operation`, `match`, `requireMatch`, `foreach`; for rows also `set`; for files also `column`, `fileName`, `contentType`, `content`, `contentBase64` |
| Expression in `values`, `set`, `defaults`, `match`, `args` | `literal`, or `op` and `args`; `find` and `findMany` also `match`; the operator of a pack may read others                                                      |

Any other key changes nothing, so a typing mistake such as `operation` for `operations` makes the rule run on more
writes than intended. It is reported as the warning `RULE_KEY_UNKNOWN`, which names the pack, the rule, the place of the
key and the nearest key. The warning is in `/_sim/api/diagnostics`, `paqvilo mirage preflight` and the pack's
diagnostics on the **Data packs** page, and in `paqvilo mirage inspect` for the startup preset. It does not stop the start. Rules that a `load()`, `createOwned()` or dataset
adds are known once a start has applied them; without a state file, preflight checks the rules that the preset declares.
Column names in `set`, `defaults` and `match` are not checked.

#### Rules that fill platform columns

The warning `RULE_FILLS_PLATFORM_COLUMN` names a rule whose `defaults`, `set` or `secondary` fills a column that the
Solution defines as an autonumber, calculated, rollup or formula column. The platform gives those values: a create has its
number before the rules run, so `set` replaces it and `defaults` never applies. Leave the column out of the rule. The
warning is reported where `RULE_KEY_UNKNOWN` is. A value of `null` is not reported. An export does not tell which columns a registered plug-in step writes, so
nothing is reported about those.

#### Delayed rules

A rule with `after: { delayMs }` (whole milliseconds, 0 to 600000; `id` required; create/update only; no `validate`)
models an external service that writes a row's outcome later, such as a cloud flow whose HTTP call returns at once and
whose function updates the row afterwards. It does not apply inside the write: once the write commits, each matching
rule (`when` evaluated on the committed row) stages a durable job that the store's scheduler starts `delayMs` later
(a manual scheduler's `advance()` in tests). Whether the rule applies is decided with the write, as for an inline rule: a
`pluginRules` switch, the rule's own flag and the steps in `pluginSteps` count as they are then. A change after that leaves
a pending job as it is. Only a deleted rule or row skips it. The job applies `defaults` and `set` to the row as it stands then, as one
Update through the record pipeline (rules, plug-in steps, flows), then `secondary`, in its own transaction. The update and
the rows of `secondary` name the user of the triggering write as the modifier, also when somebody else changed the row in
between. No native
System Job corresponds, so the job row is removed when it ends; diagnostics `RULE_FOLLOW_UP_COMPLETED`, `_SKIPPED` and
`_FAILED` report it. A failing job rolls back only its own writes, and a pending job survives a restart. It runs only
on an organization backend (`mirage serve`/`dev`, `createSimulator`).

## Portal search summary fixture

Register one trusted `portalSearchSummary` function across the packs matched to a local portal. The function stands in
for the AI; the HTTP contract, request filters and sources are the hosted API's, as a hosted site answers them. It
serves `POST /_api/search/v1.0/summary` with an `application/x-www-form-urlencoded` body holding one `userQuery` or a
JSON object `{ "userQuery": "..." }`, and `POST /_api/search/v1.0/summarystream` with `{ "UserQuery": "..." }`. Send
`X-Requested-With: XMLHttpRequest` and the portal request-verification token, as the platform's scripts do: without
`X-Requested-With` a signed-out request answers the platform's 500 error page and a signed-in one 401, and without the
token the answer is 401. Another method answers 404. The local query limit is 1,024 characters and the request body
limit is 16 KiB. An absent provider leaves ordinary route dispatch in effect.

```js
portalSearchSummary: ({ sources: [first] }) => ({
  summary: 'The local search found a matching page.',
  citationIds: [first.id],
}),
```

The provider receives `{ query, sources }` with up to ten web pages and knowledge articles the visitor's portal
search finds, as generative AI search grounds on the content keyword search indexes. A web page needs its web page
access control rules (no table permission) and the publishing-state rule (`observed.searchUnpublishedPages`, which
reports `PORTAL_SEARCH_UNPUBLISHED_PAGES_EXCLUDED` when it leaves a page out); its source holds the page ID, title and
copy as text and is cited by the page URL. A knowledge article needs a `knowledgearticle` read permission, its content
access level and read access to its `content` column; its source holds the article ID, title (when readable) and
indexed content, and is cited by the Knowledge Article page with the article id in `id`. Every citation page must be
readable by the visitor. The provider never runs for an empty source set.

Return plain summary text and a list of distinct IDs from `sources`. The answer has the hosted keys: `Summary` (the
text, then each citation as `[[n]](page url)`), `SummaryTitle` "Summarized by AI", `SearchTitle` "Other results",
`ErrorMessage`, `ResponseStatus { Code, Message }` ("Success"), `Citations` and `CitationTitleMapping` (both map
`[n]` to the page URL) and `Chunks` null. When no page is found the answer is 200 with `ErrorMessage` "I'm sorry, I'm
unable to process your question. Can you rephrase or ask another question?" and the status message "No relevant
chunks found in dataverse."; an empty summary gives "No relevant responses were found."; a request without a query
answers 500 with the same keys. `summarystream` answers `text/event-stream`: `data: <answer>` events, each a
"Partial Message" piece of the summary, the first with the titles, then the whole answer and `data: [DONE]`, as
recorded 2027-01-01. In that last answer a standard site maps each citation to its page title. An anonymous visitor's JSON answers send
`Cache-Control: private`; a signed-in visitor's send `no-cache, no-store, must-revalidate` with `Expires: -1`, as
every 401 does; `summarystream` is `private` for both. The data summarization answers, its 400 and 404 refusals
included, send the same caching headers.
[Power Pages Search Summary API](https://learn.microsoft.com/en-us/power-pages/configure/search/generative-ai#search-summary-api)

## Captured error templates

These capabilities reproduce an explicitly captured error-message suffix; the project keeps the captures and
comparisons, and verifies them for the site's source, version and method before exporting templates. Defaults stay
diagnostic, and a missing descriptor never falls back to another method or target. Templates change error text only: not
successful writes, permissions, SDK or flow errors.

- `webApiErrorTemplates: { version: 1, evidence, templates }` for the portal Web API. Each template has an evidenced
  `method` (`POST` or `PATCH` for payload readers, `GET` only for the `count-select` query error), a value-free
  `descriptor` (reader `kind`, relevant Edm types or JSON node kinds), an
  exact CRLF `suffix`, `suffixSha256`, `capturedSourceSha256` and `qualifiedVariationSha256`. It applies only with site
  evidence, `observed.webApiErrorStacks: "response-template"` and source `Webapi/error/innererror` enabling the inner
  message.
- `dataverseErrorTemplates` for `/api/data/v9.x/`, with `observed.dataverseErrorStacks: "response-template"`: the same
  fields, a `POST`, `PATCH` or `PUT` method and a descriptor with `target: "record" | "operation"`. With `version: 2` a
  descriptor is `{ position, reason }`: where in the body the reader stopped and why, in the payload reader's own words.
  Keys cannot contain case identifiers, submitted literals, schema names or routes.

Both must be plain data properties; lazy accessors and duplicate method/descriptor keys across matching packs are
rejected.

## Captured organization metadata

A Solution export does not hold the organization's complete schema, so the default `$metadata` and the service document
describe the local tables. To serve the organization's own documents, a trusted pack registers one data property:
`dataverseMetadataDocument: { version: 1, evidence, metadataVersion, sha256, document }`. `document` is the unchanged
text of a `GET $metadata` without annotations, `sha256` its hash and `metadataVersion` the number in its `ETag`. Set
`observed.webApiGlobalMetadataVersion` to the same number: Mirage serves the document, and the entity sets it lists as
the service document, only while the organization is at that version. After a local metadata change both describe the
local tables again. The document adds no table: a listed entity set the model lacks still answers as an unknown one.
Rows are written in the document's property order; an optional `rowPropertyOrders: { <table>: [names] }`, read from the
organization's own rows, ranks the properties it names first for that table, including columns the rows hold although
the document does not declare them. `expandedPropertyOrders` has the same shape for the rows an `$expand` reads whole,
where the organization writes other columns there. An optional `linkedCollections: { <table>: [names] }` lists the
collection-valued navigations in the order a row links them; `$expand=*` names the eleventh when it refuses them.
`undeclaredNavigations: { <table>: [[name, previous name or null]] }` adds the navigations rows link although the
document does not declare them, each after the one it follows. `annotatedDocument` with its `annotatedSha256` is the
text of `GET $metadata?annotations=true` at the same metadata version.
An optional `entityDefinitions` list holds every table definition of the organization as its `GET EntityDefinitions`
answers them, in that order; at the document's metadata version `RetrieveAllEntities` with the `Entity` filter answers
them in its own member order, collections empty. An optional `relationshipDefinitions` list holds the answer of
`GET RelationshipDefinitions` the same way. At that version both lists, and their `$count`, name what the organization
has.

## Portal data summarization fixture

Register one trusted `portalDataSummary` function across the packs matched to a local portal.
The fixture serves `POST /_api/summarization/data/v1.0/<entitySet>(<key>)` for one record (its primary key or a
declared, active alternate key, resolved as the Web API resolves it) and
`POST /_api/summarization/data/v1.0/<entitySet>` for a collection. The query is a portal Web API read: a record takes
`$select` and `$expand`; a collection also takes `$filter` (lambdas included), `$orderby`, `$top`, `$count` and
`$apply`; and each `$expand` takes its own `$select`, `$filter`, `$orderby`, `$top` and nested `$expand`. Every level
except an `$apply` names an explicit `$select`. A collection summarizes the page a Web API GET of the same query returns:
at most 5,000 rows, `Prefer: odata.maxpagesize` with `$top`, and the `$skiptoken` of an `@odata.nextLink` (bound to the
visitor that read it). FetchXML is not a summary source. Send `X-Requested-With: XMLHttpRequest`, the normal portal
verification token and a JSON object that may name a `Summarization/prompt/<identifier>` site setting as
`InstructionIdentifier`: without one, or naming a setting the site does not have, the summary runs without a prompt
(`instructionIdentifier` and `prompt` are null), as a hosted site answers it. The request filters are the search
summary's. Enable the fixture with `Summarization/Data/Enable=true` and the Web API settings for the root and related
tables. A site without the setting answers 400 `90041003` "Data summarization disabled for this site. Please enable
using site setting." and a missing record 404 `9004010D` "Common Data Service error occurred.".

```js
portalDataSummary: ({ record, records, recommendation }) => ({
  summary: (records ?? [record]).map((row) => row.x_description).join(' '),
  recommendations: recommendation ? [] : ['Which item changed last?'],
}),
```

The provider receives only `{ table, instructionIdentifier, prompt, record }` for a record and
`{ table, instructionIdentifier, prompt, records }` for a collection (each `$apply` row holds its grouped columns and
aggregate aliases), plus `recommendation` on a follow-up. The regular local Web API read checks apply to the visible
projection, including row permissions on expanded records. The fixture removes masked
or unreadable fields, implicit identifiers, annotations and binary attachments from the provider input. In local
mode a signed-out request uses the visitor's anonymous permissions. An empty admitted projection does not call the
handler. Input is capped at 100,000 serialized record characters by default and can be tuned with
`Summarization/Data/ContentSizeLimit` up to the local ceiling of 1,000,000. The request JSON is capped at 16 KiB.

Return a summary string of up to 8,000 characters and, optionally, `recommendations`: up to 10 follow-up prompts of up
to 500 characters each, as strings or `{ text }`. The endpoint sends `Summary` and `Recommendations` as
`[{ Text, Config }]`. `Config` is an opaque value that Mirage signs for the visitor (the signed-in contact and sign-in
session, else the anonymous visitor cookie), the summary route and its exact query options. Pass it back unchanged as
`{ "RecommendationConfig": "<Config>" }`, without `InstructionIdentifier`, to the same URL: the provider then receives
the recommendation text with the prompt of the original `InstructionIdentifier`, and the data is read again with the
visitor's current permissions. A changed, foreign or reused-elsewhere value is refused with 400
`InvalidDataSummaryRequest` before any read, and a value is valid only while the simulator that signed it runs.

Generative AI governance for site users (Copilot hub, at tenant, environment or site level) is not in the export. Record a
site whose governance blocks it as `observed.siteUserGenerativeAi: disabled`: every summary request then
answers 400 `90041001` `Generative AI features are disabled` before the site switch, any read or the pack. Hosted model
output and the hosted recommendation format are not modelled. Without the pack, normal portal dispatch applies.
[Power Pages Data Summarization API](https://learn.microsoft.com/en-us/power-pages/configure/data-summarization-api)

## OData property order

A table mapping may supply `odataPropertyOrder`: a dense array of 1 to 4096 unique structural property names taken from
that table's independently captured CSDL `EntityType` (lookups by HTTP name, such as `_sample_owner_value`). It orders
generated CSDL properties and projected Web API rows, including expanded entities; annotations precede their property
and navigation links follow their value. It only reorders admitted properties: it cannot add columns, bypass a
projection or change SDK attribute order, and unlisted properties keep the metadata order. Keep its source and hash in
project evidence.

## Recognized exports

`PACK_EXPORTS` in `mirage/lib/pack-exports.mjs` is the one registry. `validatePack` checks every recognized export when
the pack loads and returns a frozen snapshot, so readers see the validated values; a recognized export must be a plain
data property (a getter is refused). Two matched packs with the same normalized key fail with
`Ambiguous <export> registration for <key> in packs <a> and <b>`. `collectPackExport(packs, name)` returns a Map of key
to `{ value, pack }`; `packProvides(packs)` lists `{ pack, export, key }`.

| Export                                                                                                                 | Keys                                                            | Collision               |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ----------------------- |
| `scenes` (each entry declares `{ run, name?, description? }`)                                                          | Exact scene ID                                                  | error                   |
| `serverLogics`, `cloudFlows`                                                                                           | lower-case name                                                 | error                   |
| `flowIdentities`                                                                                                       | flow id or name, braces stripped, lower-case                    | error                   |
| `operationDefaults` ([default modes](operations.md#default-modes))                                                     | operation key, braces stripped, lower-case                      | error                   |
| `pluginSteps`, `pluginRuntimes`                                                                                        | canonical GUID                                                  | error                   |
| `pluginTypes`, `dataverseMessages`, `expressionOperators`                                                              | exact name                                                      | error                   |
| `customApis` (a function or `{ handler, pluginType? }`)                                                                | lower-case unique name                                          | error                   |
| `workflows`                                                                                                            | canonical id or lower-case unique name                          | error                   |
| `shell`                                                                                                                | `footerLogoClass:<class>`, `headerNotificationQuery:<template>` | error                   |
| `endpoints`                                                                                                            | endpoint id                                                     | first registration wins |
| `connectors`, `connectorDefinitions`, `connectionPrincipals`, `storageProviders`, `messageProviders`, `outboxHandlers` | exact name                                                      | error                   |
| `httpFixtures`                                                                                                         | fixture id                                                      | error                   |
| `calculatedColumns`, `rollups`, `formulaColumns`                                                                       | lower-case `<table>.<column>`                                   | error                   |
| `businessRules`                                                                                                        | canonical workflow GUID                                         | error                   |
| `virtualTableProviders`                                                                                                | lower-case data source id or table name                         | error                   |
| `virtualTables`                                                                                                        | lower-case table name                                           | error                   |
| `flowActions`                                                                                                          | action type                                                     | error                   |
| `flowTriggers`                                                                                                         | connector id                                                    | error                   |
| `hierarchies`, `transitions`                                                                                           | lower-case table name                                           | error                   |
| `serviceFixtures`                                                                                                      | `<service>.<operation>`                                         | error                   |
| `powerFx`                                                                                                              | `adapter` (one adapter per runtime)                             | error                   |
| `portalSearchSummary`, `portalDataSummary`                                                                             | `provider` (one function per runtime)                           | error                   |
| `time` ([dates that stay fresh](#dates-that-stay-fresh))                                                               | `asOf`, `exclude` and `situations` of the pack                  | every pack counts       |
| `capabilities`                                                                                                         | capability name (array) or map key                              | error                   |

[Scenes](scenes.md) run concurrent local user activity on demand. IDs are case-sensitive and match
`/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/`. Packs serving different portals can reuse an ID if they never match the
same portal. A standalone host activates all registered packs together, so their scene IDs must be unique.
Each scene supplies a `run` function.
An optional name or description must contain non-whitespace text. Names are limited to 120 characters and descriptions
to 500. If omitted, the name defaults to the ID and the description is empty.

Provider exports are validated by their owning modules
(`registerPackExport(name, { check, key?, entries?, collide? })`), which `mirage/lib/provider-modules.mjs` loads on the
configuration path. An export whose owning module has not loaded (a project test that imports only
`paqvilo/mirage/packs`) is shape-checked only and reported as `PACK_EXPORT_PENDING`. `storageProviders` and
`messageProviders` map names to factories ([storage](storage-providers.md#pack-storage-providers),
[messaging](messaging-and-outbox.md)); `outboxHandlers` maps names to functions; `serviceFixtures` see
[service fixtures](service-fixtures.md); `powerFx` see [canvas apps](canvas-apps.md); `portalSearchSummary` and
`portalDataSummary` see the [search summary](#portal-search-summary-fixture) and
[data summarization](#portal-data-summarization-fixture) fixtures; the Dataverse column, rule,
hierarchy, transition and virtual-table exports see [Dataverse contract modules](dataverse-contract-modules.md).
`capabilities` records need `name`, `kind` and a `level` of `inventory`, `contract`, `behaviour` or `native-qualified`
([capabilities](capabilities-and-preflight.md)).

Flow extension exports (both contract level):

- `flowActions`: `{ [actionType]: async ({ type, inputs }, context) => outputs }` (`flow-actions.mjs`). Adds a flow
  action type (it cannot replace a built-in or provider-backed type). Inputs are resolved; the call is journalled like a
  connector action; an `outputs.statusCode` of 400 or above fails the action.
- `flowTriggers`: `{ [connectorId]: { [operationId]: { subscribe(ctx), unsubscribe?(ctx), poll?(ctx) } } }`
  (`flow-triggers.mjs`). Hosts a connector webhook or polling trigger. `ctx` carries `processId`, `operationKey`,
  `connectorId`, `operationId`, the trigger `parameters`, `clock` and `fire(body)`, which starts a tracked run;
  `unsubscribe` and `poll` also receive the `subscription` value `subscribe` returned; `poll` answers an array of
  trigger bodies. See [operations](operations.md#execution-boundary).

`virtualTables` declares tables virtual, optionally with `fallback: 'local'`; see
[Dataverse contract modules](dataverse-contract-modules.md#virtual-providers).

An unknown key (a typo such as `customAPIs`) is a `PACK_EXPORT_UNKNOWN` warning and the pack still loads. Unknown keys of
declarative rules are [`RULE_KEY_UNKNOWN`](#rule-keys) warnings.
`discoverPacks` returns the diagnostics as `packs.diagnostics`; `validatePackExports(pack, { strict: true })` throws
instead.

## Pack configuration presets

A trusted pack may export a `configurationPresets` array (at most 100 entries):

```js
configurationPresets: [{
  id: 'sample-feature-on', name: 'Feature enabled', description: 'Synthetic variant',
  platformOverrides: { QueryLinkEntityLimit: 30 },
  portalOverrides: { settings: { 'Feature/Enabled': 'True' }, snippets: { Greeting: 'Hello' } },
}],
presets: () => ({ sample: { name: 'Sample data', tables: {}, configurationPreset: 'sample-feature-on' } }),
```

Entries follow the saved-experiment rules ([configuration experiments](configuration-experiments.md)): setting and
snippet values are strings or `null`; roles, access rules and prototype keys are forbidden. An invalid entry or
duplicate ID is a `PACK_CONFIGURATION_PRESET_INVALID` diagnostic. Valid entries are listed beside built-in and saved
presets as read-only, marked with their pack. IDs must be unique across packs, built-ins and saved presets, so use a
pack prefix; when a pack adopts a saved preset's ID the pack entry applies, and the saved copy stays visible with a
collision warning until you delete it.

- Applying a data preset (`POST /__sim/api/presets/<id>/apply`) keeps current overrides unless the body is
  `{ "applyConfiguration": true }`, which applies the linked configuration atomically with the data. At startup
  `--apply-configuration` (catalogue `mirage.presetConfiguration: apply`) does the same; the default applies data only.
- `POST /__sim/api/experiments/<id>/apply` applies a configuration preset alone; `source-defaults` resets overrides.
- Status reports `activeConfigurationPreset` (ID, source and digest), which audit entries and acceptance evidence keep
  without snippet values. A manual override edit clears it.
- Lazy data presets declare `configurationPreset` on the descriptor so listings and preflight stay inexpensive.
- `configurationPresetDiagnostics(packOrPacks, { portal, metadata, options })` from `paqvilo/mirage/packs` checks packs
  in project tests without generating lazy data; diagnostics carry IDs and messages, never override values. Their codes
  are `PACK_CONFIGURATION_PRESET_DUPLICATE`, `PACK_CONFIGURATION_PRESET_LINK_INVALID` and
  `PACK_CONFIGURATION_PRESET_LINK_UNKNOWN`.

## Schema-directed pack datasets

`paqvilo/mirage/fixtures` offers offline helpers for a project pack's `dataset()` or preset loader. None makes network
calls or changes state, mutates its arguments, runs server rules, infers personas or grants access; counts, rules and
business values belong to the project. A valid result still needs `mergeDataset` checks and the project's own tests.

```js
import { generateDataset, mergeDataset } from 'paqvilo/mirage/fixtures';

const fragment = generateDataset({
  schema, // importSolutionData(...).schema from selected local Solution exports
  seed: 'inventory-demo',
  counts: { sample_group: 3, sample_item: 12 },
  rules: {
    sample_item: {
      sample_name: { kind: 'one-of', values: ['Small', 'Medium', 'Large'] },
      sample_quantity: { kind: 'sequence', start: 1, step: 2 },
      sample_price: { kind: 'range', min: 1.25, max: 9.75 },
      sample_group: { kind: 'lookup', target: 'sample_group', source: 'generated' },
    },
  },
});
const { state: next, report } = mergeDataset(state, fragment);
```

`generateDataset` fills only tables listed in `counts`. Required scalar columns get synthetic values from exported
types, bounds, lengths, choices and defaults; optional columns are omitted unless a rule supplies them. A required owner
with no `systemuser` or `team` rows in `existing` stays unset (Dataverse assigns the caller). Unsupported required types
fail with table and column context.

| Rule `kind` | Inputs                               | Behaviour                                                                             |
| ----------- | ------------------------------------ | ------------------------------------------------------------------------------------- |
| `constant`  | `value`                              | Repeat a typed value.                                                                 |
| `one-of`    | `values`, optional `mode`            | Cycle through values, or select deterministically with `mode: 'random'`.              |
| `sequence`  | optional `start` and `step`          | Numeric sequence; defaults to 1 and 1.                                                |
| `pattern`   | `template`, optional `start`, `step` | Text with `{seq}` or zero-padded `{seq:4}` tokens; no code or field interpolation.    |
| `range`     | `min`, `max`                         | Seeded numeric selection within inclusive bounds; integers stay integral.             |
| `null`      | none                                 | Omit an optional column; required columns reject it.                                  |
| `lookup`    | optional `target`, `source`, `mode`  | Choose an allowed target row; `source` is `generated`, `existing` or `any` (default). |

- `existing: { table: rows }` supplies lookup candidates and alternate-key collision rows without copying them into the
  fragment; constant or one-of lookup values are `{ id, logical_name }` and must resolve. Row identities are reserved
  before columns are filled, so required cycles and self-lookups resolve. Seeded selection does not depend on input
  ordering.
- Active alternate keys are checked across generated and existing rows, and `mergeDataset` checks the final rows against
  the state's keys (base preset rows included). Null or empty key members and inactive keys do not enforce uniqueness.
  Text compares `CI_AI` by default; pass `collation: 'CI_AS'` when the receiving `settings.collation` is
  accent-sensitive. Equivalent datetime and numeric values collide consistently with runtime writes.
- At profile startup, a Solution key awaiting activation can already have duplicate values in the base preset.
  If the same rows still share those values after the slices run, Dataverse marks that key `Failed` and reports
  `ALTERNATE_KEY_DUPLICATES`, just as it does when starting the preset alone. A slice that inserts or patches
  another row into a duplicate group still fails with `412 DuplicateRecord`. Active keys and offline merges
  retain their usual uniqueness checks.
- Matching primary keys keep existing rows, so repeating a fragment is idempotent.
- Rules reject unknown, primary, derived and non-creatable columns, and candidate values are checked against metadata
  even when not selected. Multiselect choices accept integer arrays or comma-separated integers.
- Limits: counts 0 to 100,000 per table and 100,000 rows in total; pattern templates up to 65,536 characters, padding up
  to 32 digits.

### Remap identities

`remapDatasetIdentities(fragment, { schema, identities, existing? })` substitutes explicit primary-key GUIDs in a
row-only fragment and rewrites lookups to them, so a project fixture can move between chosen identity sets. It discovers
and transfers nothing.

```js
const { fragment: remapped, report } = remapDatasetIdentities(fragment, {
  schema,
  identities: { sample_group: { '10000000-0000-4000-8000-000000000001': '20000000-0000-4000-8000-000000000001' } },
  existing: { sample_group: destinationRows }, // when a rewritten lookup targets existing local data
});
```

- Primary keys come from `schema.tables`; lookups (typed references, scalar columns, `_column_value` aliases, N:N
  intersect columns) from `schema.targets` and relationship metadata. GUID-looking text is not a relationship. A
  polymorphic lookup must name its target through a typed reference or logical-name annotation.
- Substitutions apply once and simultaneously; keep the original fragment instead of remapping output again.
- Refused before any result: duplicate destinations or source aliases, primary-key collisions, rewritten lookups without
  a destination row, conflicting aliases, and nonempty permissions, persona roles, persona catalogues, configuration or
  plug-in sections (rebuild those against the new identities yourself).
- `report` counts `remappedRows`, `remappedLookups`, `unverifiedLookups` (untouched references the input cannot resolve)
  and `unusedIdentities`; zero unverified does not validate schema, security or keys.
- Limits: 100,000 fragment plus existing rows, 100,000 substitutions and a 1,000,000-unit work budget.

### Population and relationship coverage

`summarizeDataset({ schema, tables, existing })` reports, per column, rows that are missing, null, empty or populated
(`false` and `0` count as populated); choice-option coverage; lookups that resolve, dangle, are invalid or ambiguous (a
polymorphic scalar GUID without a target stays ambiguous); and missing, invalid or duplicate IDs. It contains metadata
names and option codes only, never row values. Coverage does not prove a native write succeeds. Limits: 100,000 selected
plus existing rows, 10,000 columns and two million column inspections.

### Project-owned TypeScript declarations

`generateSchemaDeclarations(schema, { tables })` returns `{ declarations, diagnostics }`: declaration text exporting
`Tables`, `Row`, `FixtureRow`, `Choices`, `PrimaryIds`, `Lookup` and `ExactNumeric`, which the project saves as its own
`schema.d.ts`. Unavailable types become `unknown`, and open choice sets or unknown lookup targets get diagnostics
instead of invented values. The types do not validate GUIDs, dates or business rules. Limits: 1,000 tables, 10,000
columns, 100,000 option codes and 2,000,000 bytes of text.
