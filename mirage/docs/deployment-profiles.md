# Local deployment profiles

Mirage maps named environment profiles to deployment-settings files you already have, applies a configured default, and
lets you pin a selection per portal in local state. Register file paths explicitly: Mirage does not discover adjacent
repositories, and it never runs PAC, uploads, deploys, synchronizes or connects to a service.

## Configure profiles

In a catalogue, set a site's `mirage.deploymentProfiles` (also accepted in `defaults.mirage` and the personal
`paqvilo.config.local.yml`):

```yaml
sites:
  sample:
    source: sources/portal
    environments: { dev: https://sample-dev.example.com }
    mirage:
      deploymentProfiles:
        default: dev
        required: [pages]
        enabled:
          connectionReferences: false
        profiles:
          dev:
            pages: sources/portal/deployment-profiles/dev.deployment.yml
            environmentVariables: ../solution-project/profiles/dev.json
            connectionReferences: ../solution-project/profiles/dev.json
          test:
            pages: sources/portal/deployment-profiles/test.deployment.yml
            environmentVariables: ../solution-project/profiles/test.json
            connectionReferences: ../solution-project/profiles/test.json
```

| Section                | File content                                                              | Local effect                                                                 |
| ---------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `pages`                | PAC Pages table-to-record-patch YAML, or the equivalent JSON              | Overlays exported portal records before rendering and permission compilation |
| `environmentVariables` | PAC deployment-settings object containing an `EnvironmentVariables` array | Sets current values of exported Solution variable definitions                |
| `connectionReferences` | PAC deployment-settings object containing a `ConnectionReferences` array  | Seeds local `connectionreference` records with deterministic ids             |

Formats follow the
[Pages deployment-profile tutorial](https://learn.microsoft.com/en-us/power-pages/configure/power-platform-cli-tutorial#upload-the-changes-using-deployment-profile)
and
[Solution deployment settings](https://learn.microsoft.com/en-us/power-platform/alm/conn-ref-env-variables-build-tools);
every mapped file may be JSON or YAML. A `pages` entry can also name a [module](#compute-the-patches).

**Supplied web file content (Mirage only).** A YAML or JSON `pages` profile can give an `adx_webfile` patch a
`filecontent` path. Mirage serves those bytes, including for records whose export omitted the attachment. Paths resolve
relative to the file declaring `filecontent`. A missing file or a path outside that folder fails import. A new local
web file also needs its record ID, name, partial URL and parent page ID. Instead of a path, `filecontent` can hold the
content itself, as `{ text: "…" }` or `{ base64: "…" }`: a [module](#compute-the-patches) can so change a web file
without writing it to disk.

```yaml
adx_webfile:
  - adx_webfileid: 11111111-1111-4111-8111-111111111111
    filecontent: web-files/Core.js
```

**Paths.** A string resolves against the catalogue directory (also in personal overrides); absolute paths are accepted.
`{ source: <path> }` resolves against the selected portal source folder and `{ sourceRoot: <path> }` against the
resolved source root, so both follow `--repo` and worktrees. In a Mirage project, `deploymentProfiles` may sit at the
top level or in a `portals` entry (which replaces the project's whole object; `{}` clears it) and paths resolve against
the project file. For `createSimulator({ deploymentProfiles, projectRoot })` they resolve against `projectRoot` (default
the current directory). `mirage init` copies catalogue mappings into the project with rebased paths; when the toolkit
launches the catalogue's own `mirage.project`, the catalogue mapping wins so personal overrides still apply.

**Several files.** Each section accepts a single path or a nonempty ordered list. In the Solution sections a later
file replaces entries with the same case-insensitive schema or logical name. In `pages`, files patch the same table
and record ID field by field. The last file setting a field wins, and earlier sibling fields remain in effect.
`GET /_sim/api/environment` lists the paths in `profileSelection.sources.pages` and the effective record IDs, fields
and source files in `pageChanges`, without exposing field values.

```yaml
dev:
  pages:
    - { source: deployment-profiles/dev.yml }
    - ./overlays/local.yml
    - ./overlays/web-files.json
  environmentVariables:
    - { sourceRoot: settings/shared.json }
    - { sourceRoot: settings/dev.json }
  connectionReferences:
    - { sourceRoot: settings/shared.json }
    - { sourceRoot: settings/dev.json }
```

```json
{
  "EnvironmentVariables": [{ "SchemaName": "sample_ServiceUrl", "Value": "https://service.example.test" }],
  "ConnectionReferences": [
    {
      "LogicalName": "sample_Api",
      "ConnectionId": "synthetic-connection",
      "ConnectorId": "/providers/Microsoft.PowerApps/apis/shared_sample"
    }
  ]
}
```

`${origin}` in a `Value` names the local runtime's [own origin](dataverse-plugins.md#clr-plug-in-http), so use it only in a
file for local runs.

A profile holds what an environment really has. To repair the export for local runs only, write a
[correction](corrections.md): it applies after the profile and ends when the source is repaired.

## Extend a profile

A profile that shares most files with another names it in `extends`:

```yaml
deploymentProfiles:
  profiles:
    dev:
      pages: { source: deployment-profiles/dev.deployment.yml }
      environmentVariables: settings/dev.json
    staging:
      extends: dev
      pages: { source: deployment-profiles/staging.deployment.yml }
      environmentVariables: null
```

- In each section the files of the parent come first, then those of the profile, as in a list of files: the later file
  wins. Here `staging` has two `pages` files.
- `null` drops the files of the parent in that section. It is allowed only beside `extends`.
- A parent can extend another profile. An unknown parent and a cycle are refused when the configuration loads.
- A profile in `paqvilo.config.local.yml` can extend a shared one and be the `default`, so a personal change needs no
  copy of the shared list.
- `profileSelection`, doctor and `/_sim/` → **Environment** name the parents. `profileSelection.sources` lists the
  effective files. `mirage init` writes `extends` and the profile's own files into the project file. Setup shows such a
  profile and keeps it; edit it in the Settings file.

## Expected branch

The values of a profile belong to the sources of one branch. A profile can say which, so that a run that combines them
with another checkout is reported:

```yaml
sites:
  sample:
    source: ../portal/site
    environments: { dev: { url: https://sample-dev.example.com, expectedBranch: main } }
    mirage:
      deploymentProfiles:
        default: staging
        profiles:
          dev: { pages: profiles/dev.yml, expectedBranch: main }
          staging: { extends: dev, pages: profiles/staging.yml, expectedBranch: release/* }
```

```text
Source checkout portal (/work/portal) is on branch main; deployment profile staging expects release/*.
```

`lense doctor` checks the default profile and the one named after the environment, `mirage inspect` and
`mirage preflight` the one they apply, all with the finding `SOURCE_BRANCH_MISMATCH`. `mirage compare-profiles` shows the
stated branch of each profile. A profile takes the value of the one it extends unless it has its own. The values and the
rules are those of [an environment](../../docs/configuration.md#expected-branch-of-the-sources).

## Behaviour that differs between environments

A profile file changes records. Where the environments answer differently although their records are equal, such as
another response header or sign-in path, state the value under
[`observed.profiles.<profile>`](../../docs/configuration.md#a-value-for-one-deployment-profile). A profile that exists only for
such values needs no file: declare it as `test: {}`. Where the difference is in
the data, such as a file that is active in the export and inactive on the site, use a [correction](corrections.md): it
changes the record itself, so every page and API sees the same.

## Compute the patches

A `pages` entry can name an ES module (`.mjs`) that returns the patches instead of listing them:

```yaml
dev:
  pages: ./local/overlay.mjs
```

```js
// local/overlay.mjs
export default ({ portal, profile }) => {
  const template = Object.values(portal.templates).find((item) => item.name === 'Main');
  return {
    adx_webtemplate: [{ adx_webtemplateid: template.id, adx_source: template.source.replace('v1', 'v2') }],
  };
};
```

A module can also return the bytes of a web file. This one changes a script of the export:

```js
import fs from 'node:fs/promises';

/** @type {import('paqvilo/mirage').PagesModule} */
export default async ({ portal }) => {
  const script = portal.webFiles.find((item) => item.url === '/app.js');
  const source = await fs.readFile(script.file, 'utf8');
  return {
    adx_webfile: [{ adx_webfileid: script.id, filecontent: { text: source.replace('v1', 'v2') } }],
  };
};
```

- Mirage serves these bytes as they are, with the type of the record's MIME type or else of the file name (`filename`,
  the partial URL, the exported file or the name). A script or style sheet gets no source map, because no file holds it.
- `base64` must be valid and padded. The served size has no limit; the source index reads text up to 8 MiB and page
  inspection up to 1 MiB, as for files.
- An edit of the exported file runs the module again on reload, which changes the served bytes and the source
  fingerprint. A file outside the export that only the module reads is not watched: reload after you change it.
- `portal.webFiles` lists a web file with its path in `file`, or, when an earlier profile file gave the content, with
  the bytes in `content` and no `file`.

For every module:

- `portal` is the imported export with the profile files listed before the module applied. `profile` is the active
  profile's name. The function may be asynchronous. It returns what a JSON `pages` profile contains, and Mirage
  validates the result in the same way. `filecontent` paths resolve relative to the module's folder.
- The module runs at every import: at startup, on `mirage preflight` and `mirage inspect`, and on each reload, also when only the portal
  source changed. The computed patches are part of the source fingerprint.
- An edited module is loaded again, and the process keeps each version it loaded until it ends. Modules it imports are
  loaded once per process, so restart after you change one. When the module fails because of one of them, the error says so.
- `paqvilo lense doctor --mirage` (`--all` for every site) loads the modules of every configured profile to check them:
  the top level of each module runs, its exported function does not. Keep work with effects inside the function.
  `paqvilo mirage preflight` imports the portal with the active profile (`--deployment-profile`, else the one pinned in
  the saved state, else the default), so it runs that profile's function too and exits 2 when the import fails.
- A module that cannot be loaded, throws or returns an invalid result fails the import. A running portal then keeps
  serving its last version and records `RELOAD_FAILED` with the module's name and error.
- **Trust.** A pages module is project code, like a [data pack](data-packs.md): it runs in the Mirage process with your
  rights. Mirage imports only a path that the configuration names. Only `pages` accepts a module.

## Validation rules

- Mapped sections are enabled by default; `enabled` overrides that, and `required` lists sections that must stay enabled
  with a file. Without `default` no profile applies until one is pinned, so required sections need a valid default.
  Required means the file must exist, not that every patch target exists.
- Pages patches use the importer: record ids win over names, language and record identity are kept, and an unresolved
  target is a `DEPLOYMENT_PROFILE_TARGET_UNRESOLVED` finding of severity error, with the record and the file. The portal
  still starts: the patch changes nothing.
- Environment variable settings need exported Solution definitions; types and definitions are never invented. An entry
  whose `SchemaName` has no definition changes nothing, is not counted in `counts.environmentVariables` and is reported
  as a `DEPLOYMENT_PROFILE_VARIABLE_UNDEFINED` warning naming the profile and the schema name.
- Connection references are local configuration only: they do not authorize or run Power Automate connections. An empty
  `ConnectionId` is an unset reference, skipped and reported as `DEPLOYMENT_PROFILE_CONNECTION_UNSET`; it does not
  remove a reference set by an earlier file.
- Unknown ids, unsupported fields, duplicate names within one file and malformed active files are rejected; disabled
  files are not read. Doctor reports file and parse readiness per profile, with YAML errors as file, parser code and
  line/column, never source excerpts.
- An explicitly selected invalid profile, or a pin that no longer matches the configuration, fails startup rather than
  apply part of an environment. A stale pin exits 1 with this message, printed as one line
  (`configured: none` when no profile is configured):

  ```text
  Select a configured deployment profile: the locally pinned profile "<id>" is not configured (configured: <ids>).
  Remove simulator.deploymentProfilePin from <state file>, or restore the profile.
  ```

  Delete that key from the named state file, or restore the profile in the configuration, and start again.

- A site without `deploymentProfiles` can use a profile file of its export as it is: `deploymentProfile: NAME` in the
  configuration, or `--deployment-profile NAME`, applies `deployment-profiles/NAME.deployment.yml`, the file that
  [`pac pages upload --deploymentProfile NAME`](https://learn.microsoft.com/en-us/power-pages/configure/power-platform-cli#use-deployment-profile)
  reads. Map `deploymentProfiles` to add variables or connection references, to extend a profile or to change it while
  Mirage runs. Use one of the two, not both.

## Compare the profiles

```sh
npx --no-install paqvilo mirage compare-profiles --site sample
npx --no-install paqvilo mirage compare-profiles --site sample --profiles dev,test --json
npx --no-install paqvilo mirage compare-profiles --site sample --exported
npx --no-install paqvilo mirage compare-profiles --site sample --suggest dev=test
```

The command shows what each profile gives for every key that a profile or the export sets. It reads local files only and
changes nothing.

```text
Orders/NewFormEnabled      export true     dev false     test true  staging (export)
Site/SignIn/DialogEnabled  export false    dev (export)  test true  staging true
x_ServiceUrl               export missing  dev A         test B     staging missing
```

**What is compared.** The value of each content snippet and site setting, the page of each site marker, the state of each
web file, the source of each web template, the copy of each page and each Solution environment variable. Also every
other field of any record that a profile patches, such as the content of a web file or a column of a table permission.
The connections of connection references are not compared; one without a connection is a finding.

**How to read it.**

- `(export)`: the profile does not set the key, so the exported value applies. `missing`: there is no value. `empty`: the
  value is an empty text.
- Flags, numbers and short option texts are printed. Any other value is a letter: equal letters in one line are equal
  values. Values that look secret, and those of Secret variables, are always letters. Line ends do not count as a
  difference.
- A key that the name alone does not tell is shown as the target of its [correction](corrections.md), such as
  `{ webpage: Home, language: en-US } copy` for the text of a page in one language. `target` in `--json` has it for every row.
- The text lists the keys that differ. `--json` has every key in `rows`, and the same letters instead of values.
- The command states facts. It cannot know which value is right, and it does not judge an address by its host name.

| Finding                          | Severity | Meaning                                                                                                     |
| -------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------- |
| `PROFILE_RECORD_ABSENT`          | error    | A profile names a record that the export lacks                                                              |
| `PROFILE_NAME_DIFFERS`           | warning  | The name in the profile is not the name of the record with that ID                                          |
| `PROFILE_VALUES_DIFFER`          | warning  | The profiles disagree, or some leave the key out and inherit another value from the export                  |
| `PROFILE_VARIABLE_MISSING`       | warning  | A variable is missing or empty in some profiles, and others set it                                          |
| `ENVIRONMENT_VARIABLE_UNDEFINED` | warning  | No default, Solution, correction or profile gives a declared variable a value; info when nothing reads it   |
| `CONNECTION_REFERENCE_UNDEFINED` | warning  | No profile and no correction gives a declared connection reference a connection; info when nothing reads it |
| `PROFILE_NOT_COMPARED`           | warning  | A profile cannot be read, or its pages module fails, so it is compared with nothing                         |
| `PROFILE_CORRECTIONS_NOT_READ`   | warning  | The corrections of a profile cannot be used, so its differences all count as unexplained                    |
| `PROFILE_VALUE_REDUNDANT`        | info     | The value equals the export and changes nothing                                                             |
| `PROFILE_FILE_NOT_REGISTERED`    | info     | The `deployment-profiles` folder of the export has a file that no configured profile names                  |

The command exits 1 for an error finding and for a profile that cannot be loaded, which it names and leaves out.
Differences alone exit 0. With fewer than two profiles that can be compared, or with every section off, the report says `Nothing compared`: `--json`
has `nothingCompared: true`, and the counts of equal and differing keys are null. A section that `enabled` switches off
is named as not compared, in `disabledSections` of `--json`. An empty `--profiles` list is refused.

### Variables and connections without a value

`compare-profiles`, `inspect` and `preflight` report each environment variable and connection reference that a Solution
declares and a configured profile leaves without a value, for every profile and not only the active one:

```text
ENVIRONMENT_VARIABLE_UNDEFINED: No default, Solution or profile gives the environment variable x_Region a value with dev, test. Read by site setting Orders/Region.
```

`profiles` and `readBy` hold the same in `--json`, and `readByKind` groups the names of the readers as `setting`,
`cloud flow`, `plug-in` and `page or script`. The readers are:

- site settings that take their value from the variable;
- cloud flows;
- plug-in code: step configurations, and the C# files of `pluginAssemblySources` that show a read (below);
- templates, snippets, pages, forms, lists and server logic.

A message says `Only plug-in code reads it` when no other kind of reader was found. A finding with a reader is a warning;
without one it is `info`.

Mirage does not compile the C# files. A file shows a read when a string literal that is the name is an argument of a call or
an indexer, is compared, or initializes a constant, field or variable that the code refers to: as `Type.Name` in any file
of the assembly, or by its name in the same file. Any other place, such as a constant that nothing refers to, a text that
holds the name among other words, a comment, or a reference from a partial class or `using static` in another file, is
not proof. The DLL that a start would run (the build in `pluginAssemblyBuilds`, else the exported file) is searched too,
and its literals never prove a read. The finding lists such places in `namedIn` and says `It is named in …`. A name that
the code puts together is not found. When nothing reads the name and an assembly has neither a DLL nor sources, the
message names it as not searched. A default value in the Solution, a
[correction](corrections.md#solutions-flows-and-roles) and a value of the setting `environmentVariables` count as defined. When
other profiles set a variable, `compare-profiles` reports it as `PROFILE_VARIABLE_MISSING` instead.

**Differences that are meant.** List their keys in `differs`. They stay in the table, marked `(intended)`, and are no
longer a warning. All others stay visible. An entry is about the values only: a variable that a profile lacks, or has
empty, while others set it is still `PROFILE_VARIABLE_MISSING` and counts as unexplained. Where the absence is meant too, write the
entry as `{ key: <name or pattern>, orMissing: true }`. A key is the name of the record or the
variable, in any case; put the table before it when two tables use one name. A key can be a pattern, with the same signs as
the URL patterns of a catalogue: `*` stands for any text without a slash, `**` also for text with slashes, and `?` for one
character.

```yaml
deploymentProfiles:
  differs:
    - Site/Telemetry/Key
    - shop_*Url
    - 'sitemarker:Orders'
    - 'Site/Telemetry/**'
    - { key: shop_DebugUser, orMissing: true }
```

In a catalogue, the list of a site extends the list under `defaults` or of its organization. `differs: { replace: [...] }`
takes only the keys that it names. In a personal file a list replaces that of the shared file at the same place, as other
lists do. The `deploymentProfiles` of a portal in a project file stand alone, with their `differs`.

**Differences that a correction closes.** With the [corrections](corrections.md) of the site a local run can already have
equal values. The command applies them to each profile as a start would. A difference that they close is marked
`(corrected locally by <id>)`, its finding is information only with `correctedBy`, and it counts as `corrected` instead of
unexplained. The profile itself still needs the repair. Only an entry that is applied to a profile closes a difference. When the
profiles still differ with it, the row says `(partly corrected by <id>)`. An entry for this profile that is not applied, for
example because the source has changed or its optional file is missing, is named with its status. Both stay unexplained, and
`unrepaired` in JSON lists them with `id` and `status`.

**Files that nobody registered.** `--exported` adds the YAML files in the `deployment-profiles` folder of the export as
`exported:<name>`. It also works without configured profiles.

**Suggested corrections.** `--suggest dev=test` prints one correction for each difference that `differs` does not list and no
correction closes.
Each gives `dev` the value of `test` with `set: { profile: test }`, so no value is copied. `purpose` and `reason` are
empty, and the file is refused until a person has filled them in, with the `defect` or `evidence` that the purpose needs. A
difference between two environments is not always a defect: decide about each entry, or delete it. Comments at the
top name the differences that no entry can state, such as a record that one profile lacks or a value that looks secret.

An entry names the value it expects now. A value that the table hides stands there as its SHA-256, and anyone who reads
the file can test guesses against that hash. So these are left out as well: a value with fewer than 20 characters, and an
address with a user name, a signature, a code, a key or a token. A longer value that can be guessed, such as an e-mail
address, still can be: check the file before you commit it. The content of a web file always stands there as its hash.

`paqvilo lense doctor --mirage` prints the number of unexplained differences. `paqvilo mirage inspect --json` has the
counts, errors and warnings in `profileComparison`. Both run a [module](#compute-the-patches) among the `pages` files as a
start with that profile does. A profile that still cannot be compared, for example because its module fails, is the warning
`PROFILE_NOT_COMPARED`. It fails `inspect --fail-on warning`, and `doctor` with `--strict` or `--fail-on warning`.

**The hosted site.** Whether a profile matches what its environment really has is
[another comparison](hosted-comparison.md).

## Select a profile locally

In `/_sim/` → **Environment**, choose a registered profile and its sections, then **Apply and pin locally**. The portal
and seeded data recompile immediately and `{ profile, enabled }` is stored as `simulator.deploymentProfilePin` in local
state; restarts reuse it. The choice of [corrections](corrections.md#choose-what-a-run-applies) is kept there too. **Use configured defaults** removes the pin; with no required sections, **No profile** pins
the source defaults. Pins never write back to the catalogue or exports.

```text
GET /_sim/api/environment             # profileSelection: mappings, active flags and counts
PUT /_sim/api/environment/profiles    # {"profile":"test","enabled":{"connectionReferences":false}}
PUT /_sim/api/environment/profiles    # null removes the pin and reapplies the configured default
```

Mutations need the administration token in `x-sim-csrf` (`csrf` of `/_sim/api/status`, or `simulator.csrf`); without it
the answer is 403. Clients submit only registered profile ids and section flags, never paths: an unknown profile or
another key answers 400 `InvalidDeploymentProfile`. A successful `PUT` answers the new `profileSelection` (`profile`,
`enabled`, `sources`, `pinned`, `counts`, `diagnostics`, ...); it shows paths and counts, never file values. The
[standalone runtime](standalone-organization.md) (`--runtime model-driven` or `dataverse-api`) answers this `PUT` with
501 `NotImplemented` and the reason; so does a Power Pages runtime without `deploymentProfiles`.

- Precedence: exported source → selected profile → `environmentVariables` of the site or project → manual local overrides. Manual
  overrides survive a profile switch; rows seeded by a disabled or replaced profile section are removed.
- Active profile contents, and the files their `filecontent` values name, are part of the source fingerprint. These files
  are watched even outside the source roots: an edit raises the revision. A failed switch or reload keeps the last working portal, state and fingerprint. Changing the mapping itself
  needs a restart.
- `mirage inspect` and `mirage preflight` take `--deployment-profile <id>` to read the site with another configured profile
  for this run: its records and values, its corrections and its
  [observed settings](../../docs/configuration.md#a-value-for-one-deployment-profile). Preflight names the profile in
  `sources.deploymentProfile` and keeps the pinned choice of corrections. An unknown id is refused with the configured ones. For a site without `deploymentProfiles` the option names a
  profile in the export's own `deployment-profiles` folder. `--profile` is a startup profile (`mirage.profiles`).
- Without that option, bootstrap, inspection and project bootstrap read the configured default, never a runtime's pin. Lense attached to a
  live environment inspects with the export's own profile that the environment names
  (`environments.<env>.deploymentProfile`, [configuration](../../docs/configuration.md)), else with the profile named
  like that environment (case-insensitive), and reports `INSPECT_PROFILE_NOT_FOR_ENVIRONMENT` (info) when none is,
  keeping the default. Name the export profile when a local profile adds patches that are never deployed. A profile
  without an enabled `pages` file patches no records, so inspection reads the export as it is, as the runtime does.

## Environment variable types, effective values and secrets

Solution environment variables keep their exported type: String (100000000), Number (100000001), Boolean (100000002),
JSON (100000003), Data source (100000004) and Secret (100000005); values are text. The effective value is, lowest first:
definition default → Solution value → selected profile → `environmentVariables` of the site or project → `/_sim/` or persona local
value. Seeding writes it into the `environmentvariablevalue` row, so Web API reads, `RetrieveEnvironmentVariableValue`
and `effectiveEnvironmentVariables(state)` (`mirage/lib/secret-resolver.mjs`) agree.

The enhanced [Site Setting table](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/reference/entities/mspp_sitesetting)
uses `mspp_source` 0 for Table and 1 for Environment Variable. Mirage uses the definition lookup
(`mspp_environmentvariable` or `_mspp_environmentvariable_value`) first. If the exported ID is absent or differs from
the locally seeded ID, Mirage tries `mspp_envvar_schema` case-insensitively. It also accepts the equivalent short and
`adx_` keys. Profile switches and Solution reloads compute settings from the incoming environment rows. Removing a
Solution default also removes its local fallback, including any former Key Vault reference. A missing
definition or unsupported Data source variable leaves the setting unset and records a warning.

Server logic reads non-secret values with `Server.EnvironmentVariable.get(name)` (case-insensitive).
Mirage returns `null` and records `SECRET_NOT_EXPOSED_TO_SERVER_LOGIC` for a Secret variable there. Use
`Server.SiteSetting.Get(name)` for an authorized, bound setting. Mirage resolves it as the organization's local
SYSTEM principal. Live [Power Pages site settings](https://learn.microsoft.com/en-us/power-platform/alm/power-pages/environment-variables-for-site-settings#configure-environment-variables-as-secrets)
require the site's own app to have secret read access. Page inspection (`/_sim/api/page-resources`, Lense) shows
`[secret]` even after local overrides. Keep secret values out of page content, responses and log messages.

A Secret variable's value is a Key Vault reference, never the secret:

```text
/subscriptions/{sub}/resourceGroups/{rg}/providers/Microsoft.KeyVault/vaults/{vault}/secrets/{name}[/{version}]
https://{vault}.vault.azure.net/secrets/{name}[/{version}]
```

Paqvilo never contacts Key Vault. The project `secrets` map binds `<vault>/<name>` to where the value lives on this
machine at resolve time:

```yaml
secrets:
  fx-vault/func-key:
    source: environment # read process.env[variable] at resolve time
    variable: FX_FUNC_KEY
    versions: { current: v2 } # optional: a reference naming another version is missing
    expiresOn: 2026-12-31T00:00:00Z # optional: expired after this instant
    allow: [77777777-7777-4777-8777-777777777777] # principal ids; absent means nobody (fail closed)
    disabled: false
  fx-vault/other:
    source: protected # a Windows DPAPI blob for the current user
    protectedValue: AQAAANCMnd8BFdERjHoAwE/Cl+sBAAAA # base64; validated as base64 at load
```

- The resolver rejects `value` and `secret` keys. Solution seeding and `UpsertEnvironmentVariable` reject nonempty literal
  values and defaults for Secret variables. The simulator administration table hides malformed imported references.
  Local version matching follows [Key Vault's case-insensitive identifiers](https://learn.microsoft.com/en-us/azure/key-vault/general/about-keys-secrets-certificates#object-identifiers).
  Mirage models one current version per entry and permits short fixture versions such as `v2`.
- `RetrieveEnvironmentVariableSecretValue` works only in a flow, as an action of the Dataverse connector. A direct call to
  the Web API or from a plug-in is refused for every caller and variable: 403 `0x80040256` `Access Denied.` (recorded
  2026-12-23). Read the secret in a flow, or from the project's own configuration.
- In a flow the action resolves the reference for the flow's user when a `secrets` map exists. Its answers are recorded
  (2026-12-24, two runs):
  - 200 with the value, also for an expired secret. The upper and lower case of the name does not matter.
  - 400 `0x80040216` `Error occurred while reading secret. See server logs for details.` for a secret that is disabled or
    missing, for a vault that Dataverse may not read, and for a variable without a value. In Mirage this also covers a user
    who is not in `allow` and a reference without an entry in `secrets`; the resolver diagnostic names the reason.
  - 400 `0x80040216` for an unknown name and for a variable of another type; 400 `0x80040203` for an empty name; 400
    `0x80048d19` for a `null` name.
  - The refused action is `Failed` and has no `error`: read `body('<action>')?['error']`, not `actions('<action>')?['error']`.
  - Not recorded, because it is outside the purpose of a local development tool: a flow whose user has no rights in
    Dataverse (403 here) or no role on the vault. Without a `secrets` map Mirage answers 501.
- `NotifyEnvironmentVariableSecretChange` only validates its arguments.
- `RetrieveEnvironmentVariables`, OData reads of `environmentvariablevalues` and `/_sim/api/environment` return the
  reference only. The environment table omits `value` and `effectiveValue` for secret definitions, reports `defaultValue` as
  `null` and adds `reference` and `secretStatus` (`bound`, `status`, `version`, `expiresOn`; `not-configured` without a resolver).
- Resolver diagnostics (`SECRET_DENIED`, `SECRET_MISSING`, `SECRET_EXPIRED`, `SECRET_DISABLED`, `SECRET_UNBOUND`) name
  the `<vault>/<name>` key and the reason, never the value.
