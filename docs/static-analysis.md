# Offline Power Platform source analysis

`paqvilo analyze` (also `paqvilo lense analyze`) reviews local Power Platform sources read-only. It
never executes project modules, Liquid, Power Fx, build scripts, scanners, PAC, browsers, flows,
connectors or tenant requests.

```sh
npx --no-install paqvilo analyze --source <folder> --json
npx --no-install paqvilo analyze --project <project.yml> --fail-on warning --json
npx --no-install paqvilo analyze --config <catalogue> --all --json
npx --no-install paqvilo lense doctor --config <catalogue> --all --json
```

`--source` and `--project` need no portal, environment or catalogue. With `--config` (and `--site` or
`--all`), analysis follows each site's portal source, declared Solution roots, project metadata, Code
Apps and Canvas sources, including standalone Dataverse/model-driven runtimes; `--source` then overrides
the portal source. Configuration selects inputs without importing packs or providers. Run
`paqvilo analyze --help` for every option.

For a standalone Dataverse or model-driven project, `--project` follows a local `extends`
path relative to the project file. For example, the following project selects the `inventory` site.

```yaml
version: 2
extends: ../settings/paqvilo.config.yml
site: inventory
runtime: { kind: dataverse-api }
```

The catalogue's normal site selection applies if `site` is omitted. Personal catalogue settings and
checkout overrides apply as for `--config`. The site's portal `source` and `mirage.solutionRoots` use the
checkout root. Catalogue `mirage.codeApps[].dir` and `mirage.canvas.sources` use the catalogue folder.
Analysis also reads declared sources from the site's linked project without following its inheritance
again. Explicit project `solutions`, `portals`, `codeApps` and `canvas.sources` use the project folder
and replace the corresponding inherited list, including when empty: `portals: []` keeps an inherited portal out of the
review. The selected site's
`analysis.limits` include catalogue defaults. Each `--analysis-limit` overrides just the named ceiling.

The project also inherits what the site says about its findings: `acceptedFindings`, `corrections` and `deploymentProfiles`.
So `--project` and `--site` judge the same sources alike, in `analyze` and in the Mirage commands `inspect`, `preflight`,
`corrections --check` and `compare-profiles`. A key that the project states replaces the whole inherited one; the two are
not merged. `acceptedFindings: null`, `corrections: null` and `deploymentProfiles: {}` leave the inherited one out. The
`sites` and `environments` of an entry are compared with the name of the inherited site and the environment that a check of
that site takes by itself. `lense doctor` has no `--project`: it checks a site, and the project that the site links.

For literal credentials in variables and flows, see [Literal credentials](#literal-credentials).

`DV-SOLUTION-001` reports a Solution version that is not two to four numeric parts: one part, five or more, or text.
Dataverse imports such a version and keeps it as written, but creating the `solutions` row with it through the Web API is
refused. `1.0` and `1.0.3` are not findings.

## Findings and gates

`--fail-on` is `none`, `error`, `warning` or `hint`; `analyze` defaults to `error` and `doctor` to `none`,
so doctor's operational verdict stays independent of source advice. With `error`, `warning` or `hint`, either a finding at or above the selected
level or incomplete inspection of supported sources fails the check. A finding in
[code that nothing uses](#code-that-nothing-uses) counts only with `--fail-on-unreachable` (`failOnUnreachable` in the API).

Each result has a `verdict`: `ready` (complete, no finding at the threshold), `incomplete` (inspection did
not finish, whatever the threshold) or `error` (a finding reached the threshold). Text output uses it as
the report heading; a report that fails before analysis, such as a configuration error, is headed ERROR.
With `--fail-on none`, the gate reports `ready: true` even when the verdict is `incomplete`. Check `complete`
and `coverage.exhaustedLimits` before relying on a report.

To fail on chosen rules whatever their severity is, name them with `--fail-on-rule`, or for every run in the settings of the
site:

```yaml
sites:
  sample:
    source: ../portal/site
    environments:
      dev: https://sample-dev.example.com
    analysis:
      failOnRules: [DV-ENV-001, FLOW-SEC-002, FLOW-SEC-005]
```

```sh
npx --no-install paqvilo analyze --site sample --fail-on-rule DV-ENV-001,FLOW-SEC-002
```

`analyze` and `lense doctor` then fail on each open finding of these rules, also with `--fail-on none`; all other findings
still follow `--fail-on`. Such a run is a gate: it also fails on incomplete inspection. `--fail-on-rule` replaces the list of
the site, and `--fail-on-rule none` leaves it out. An unknown rule is refused. Findings that are
[accepted](../mirage/docs/accepted-findings.md) do not count, so a gate can pass the known ones with their defect and fail on
a new one: give the entry the `count` of what is known in the file, and one more finding fails the run. `mirage preflight`
takes `--fail-on-rule` for the codes of its own findings.

- **Error:** a proven invalid local source contract.
- **Warning:** a concrete risk or inconsistency to review; intended configurations may be valid.
- **Hint:** a possible improvement, missing context or unresolved dependency.

Findings are listed errors first. `--summary` prints only the counts and the errors, and `--min-severity` leaves out the
findings below a severity ([findings](cli.md#findings)). Neither changes the gate.

Findings carry a stable rule ID, severity, category, confidence, source-relative location, explanation,
remediation and references. Messages omit source excerpts, setting values, action names, source URLs and
parser error text (`FLOW-EXPR-003` names the flow, action and input it is about); paths and validated metadata
GUIDs remain, so keep private reports under the project's
ignored `.paqvilo/`. Text output prints file paths relative to the working directory (terminal links) with
terminal controls escaped; `--json` keeps root-relative labels.

`PAQ-SOURCE-001` marks syntax that cannot be parsed, including malformed XML or embedded JSON. A readable
enhanced component envelope with absent or unsupported record content gets `PAQ-SOURCE-002` and incomplete
coverage. An empty `<content></content>` in an exported `powerpagecomponents/<guid>/powerpagecomponent.xml`
whose component ID matches the folder is counted under `coverage.emptyComponents`. It supplies no record
or setting. A site setting (component type 9) in such a file that has no `<content>` element, or only
`<content/>`, is a setting without a value: an export writes it so. Loose files without a payload or with an
empty one still need investigation. An explicitly empty or null setting in a supported record is valid.

Locations are exact where text/YAML positions exist. In a JSON or YAML document read as data (flows,
connectors, MCP registrations, Code Apps, package and mobile configuration, Dataverse deployment settings
and specs) a finding points at the value its `field` names, or the object that lacks it; YAML aliases and
merge keys resolve to the anchor's position. Content decoded from an embedded string (such as a flow's
`clientdata`) uses an approximate declaration anchor (`exactLocation: false`). A Dataverse XML finding
points, approximately, at the child element its `field` names, else at the owning element. Finding
IDs depend on rule and location: they are not waivers and change when source moves.

A finding that has to stay for a while can be listed with its reason instead of lowering the gate:
[accepted findings](../mirage/docs/accepted-findings.md).

## Web API field lists

`PP-API-006` (warning) compares the [Web API](https://learn.microsoft.com/power-pages/configure/web-api-overview) requests
in web templates, web files, page copies and snippets with `Webapi/<table>/fields`. A request that names a column outside
the list is refused as a whole with 403 `90040101`. There is one finding for each table and field list. It names the
setting, all columns and relationships that the list lacks, and the requests that need them: the text lists file and line
of each, and `requests` in JSON adds the methods and columns of each one. It suggests one [correction](../mirage/docs/corrections.md)
for the table. The suggestion is refused until a person fills in its `defect`. A correction does not change the site: the
portal's owner must add the columns there.

- **Read:** `$select`, `$filter`, `$orderby`, `$expand` with its nested options, FetchXML, the keys of a JSON body,
  `@odata.bind` names, `$ref` navigations and `PUT` to one column. A constant, a variable of the same function and the
  branches of an `if` are followed. A read without `$select` is reported when the list names a lookup only by its logical
  name and not as `_x_value`.
- **Written names:** the keys of a body, `@odata.bind` names and `$ref` navigations need their exact name in the list, in the
  same letter case. `_x_customer_value` in the list lets code read the lookup, not write it. A bound name that the list has
  only in another letter case is left to `PP-API-005` when that rule reports it for the list. That rule reads the values of
  the export, so a letter case that only the selected profile has is a finding of `PP-API-006`.
- **Activities:** a read of a common column of a custom activity, such as `subject`, needs it in
  `Webapi/activitypointer/fields`. A write needs every column in the list of the table itself, as Mirage does.
- **Relationships:** the navigation property of a `$ref` request is in `relationships`, apart from `columns`.
- **Not judged:** a table that is not enabled, a list that is `*`, empty, taken from a view or not resolved, `$apply` with
  the `$orderby` beside it, an address that names a host (`https://…/_api/…`), and everything that the script builds at run time.
- **Sent as data:** an address that is only part of what is sent is no request, and there is no finding. That holds for a
  text in an argument or a body beside the address of a cloud flow (`sentToFlow` in the coverage), and for one in the `data`
  or `body` of a request to any other address that stands there in full (`sentAsData`). A text in a content snippet or in
  an entry of an object is followed through its name into the other sources. Every use has to be such a one: a text that is
  also requested, goes to `/_api/$batch` or server logic, or has a use that the analysis cannot follow keeps its finding.
- **Counted:** `coverage.webApiFields` and the text report give the number of requests, how many were compared, and the
  reasons why others were not.
- **Corrections:** a finding that the corrections of the judged profile resolve is marked `Corrected locally by <id>`, and
  `correctedBy` in JSON lists the entries. That holds for an entry that changes the field list and for one that changes the
  page code. The finding stays in the report, because the portal still has the defect, but it does not count for
  `--fail-on`; `correctedCounts` has the numbers. The corrected requests are compared as a whole with the corrected lists:
  an entry resolves nothing when it takes away another column that the requests of the table need, or when the corrected
  code asks for another column that is not listed. An entry that lacks some of the columns, no longer fits the source or
  belongs to another profile resolves nothing either, and the finding says which. `*` is a wildcard only as the whole
  value, so `x_name,*` needs the entry like `x_name` does. `coverage.webApiFields.correctionsNotRead` says why refused
  corrections files were not read.
- **Other corrected settings:** the corrected site also has the corrected `Webapi/<table>/enabled` and `UseFieldsFromView`,
  the settings that a correction switches on or off, and those that it adds. The finding stays open, and says why, when the
  corrections disable the table, switch its list off or take its columns from a view that the list does not cover. A list
  that a correction sets to `*` resolves writes only: the local run refuses reads of such a table (403 `90040122`), unless
  the site has `observed.webApiWildcard: exempt`.
- **Profile:** the values of the site settings are those of one deployment profile: `--deployment-profile <id>`, else the
  one named like the environment, else the site's default. Only `PP-API-006` reads it. A profile file that is an `.mjs`
  module is not run, because the analysis runs no project code, and is reported as not read.

An [accepted finding](../mirage/docs/accepted-findings.md#requests-to-the-web-api) for this rule lists the requests that it
accepts, with their file, methods, columns and relationships. A request that is added later opens the finding again. An
entry that names only a file or a part of the message accepts nothing and is reported as `ACCEPTED_FINDING_BROAD`.

The rule reads scripts without running them, and marks the findings in code that nothing uses.

### Code that nothing uses

A `PP-API-006` finding is marked when nothing in the sources leads to its code. The message then ends with, for example,
`Not reachable: nothing in the sources calls the function loadOld.`, and the JSON report has:

```json
{ "reachable": false, "unreachable": { "kind": "function", "name": "loadOld" } }
```

Code that nothing uses has a finding of its own, apart from the requests of the same table that are in use. Such a finding
stays in the report and in the counts. It does not count for `--fail-on` unless `--fail-on-unreachable` is
given. A finding without `reachable` is not proven to be in use.

| `kind`            | Marked when                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------- |
| `function`        | No script, markup or string names the function, also one that is an entry of a named object |
| `object-key`      | Nothing names the key of a named object, or of a content snippet that is one object         |
| `content-snippet` | No Liquid, script or record names the snippet                                               |
| `web-template`    | No Liquid includes the template, and no page template, website or other record names it     |
| `web-file`        | Nothing names the script file or its partial URL                                            |

Code that only unused code names is unused too. A mention in a comment is no use. Any other mention counts as one, so some
unused code stays unmarked. Nothing is marked in these cases:

- a value of an entry that runs as the object is made, whoever reads the entry: `{ totals: fetch(url) }`, also with `await`,
  `new` or a function that is called where it stands or handed to a call. An address or a function in such an entry is
  marked;
- a function name that a script or Liquid puts together and uses as a name, such as `window['load' + kind]()` or
  `onclick="load{{ kind }}()"`. The text can also reach the brackets through a variable, an entry, a `data-` attribute, the
  result of a function or an argument of one. A message that only ends with the same letters, such as
  `'error in load' + code`, is no such use;
- an object that is passed on, walked through or read with a variable key, also as `urls?.[kind]`. A call such as
  `pick(urls, 'names')` only reads the entry `names` when every function `pick` of the sources does no more with the object
  than read it by that key, as `urls[key]`. What such a function calls is not followed;
- a snippet with a name that the pages of the platform read, such as `Account/…` or `Header/…`;
- snippets or web templates, when one of them is looked up with a name from a variable;
- everything, when a source file could not be read.

Some names cannot be followed, and then code can be marked although it runs: a name that is put together and given to a
function of a library that looks it up, collected in a list, built in more steps than above, or read from a service. Check
a marked function for such a call before you delete it.

Pages, basic forms, advanced form steps and lists have no references to follow: visitors open them. Only the functions in their
scripts are checked. A method of a class is not checked. `coverage.webApiReachability` and the text report give the number of
marked findings and the kinds that were not checked.

## Source domains

Rules follow each source contract rather than assuming every file belongs to Power Pages. Reports show
recognition and limitations per domain.

| Source domain                       | Inspection boundary                                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Power Pages and web content         | Standard/enhanced records, settings, roles and table permissions; parsed HTML, CSS and Liquid/FetchXML patterns                      |
| Dataverse and ALM                   | Solution metadata, declared dependencies, schema/registrations and environment/connection configuration; literal query contracts     |
| Model-driven apps                   | Exported forms, event/resource bindings and metadata associations; published/runtime state remains separate                          |
| PCF                                 | Control manifests, properties/resources/features and package/build contracts; requirements stay host-specific                        |
| Canvas                              | Supported PA YAML/legacy source and formula structure/patterns; formulas are not evaluated                                           |
| Code Apps                           | Explicit app/SDK/CLI/configuration, build/dependency/lock contracts and initialization patterns                                      |
| Power Automate                      | Exported flow structures, action/dependency graphs, connection bindings and source safety/performance hints                          |
| Custom connectors                   | Recognized OpenAPI operations, local references, parameters and security declarations; endpoints are not contacted                   |
| MCP apps                            | Recognized tool schemas, annotations and implementation pairing; annotations do not prove behaviour                                  |
| Native mobile and extensions        | Source/package declarations and transferable project-quality guidance; native build/dispatcher/host/device evidence remains separate |
| Governance and process intelligence | Explicit evidence-required capabilities; application exports cannot establish tenant policy, health or business process metrics      |

`coverage.domains` distinguishes reviewed, partially inspected and absent inputs. `capabilities` lists
what build, package, query, connector test, deployment, host/device, tenant and process operations would
need; these are requirements, not executed checks, and missing PAC/.NET is never a source-review error.
Package declarations do not establish installed versions.

Some advice needs context: public access may be deliberate, view-based Web API fields need actual view
evidence, dynamic query builders cannot be inferred from literals, and project routes or server-managed
field allowlists are not universal contracts.

### Escaped flow expressions

`FLOW-EXPR-003` is a hint for a cloud flow or Logic App action input that starts with `@@item(`,
`@@body(` or `@@outputs(`, also inside a key/value map or an array. The doubled `@` is the
[language's escape](https://learn.microsoft.com/en-us/azure/logic-apps/workflow-definition-language-schema):
the flow writes the text with one `@` removed and does not evaluate it. A Select with
`"select": "@@item()?['new_code']"` gives `@item()?['new_code']` once per row. To evaluate the value, start
it with a single `@`; in the designer, enter it as an expression. Keep `@@` when you want the literal text.

The message names the flow (its exported display name, else the file name), the action and the input path,
and `field` is that path, such as `actions.Two.inputs.select.code`. Names are cut to 80 characters. Text
that only contains `@@` elsewhere, such as after other words, is not reported.

### Azure site settings

For each website, `PP-AI-001` checks that an export declaring either
[Application Insights server setting](https://learn.microsoft.com/en-us/power-pages/go-live/monitor-server-diagnostics-application-insights)
has both a connection string and a telemetry selection. `PP-AI-002` checks connection string syntax and the
instrumentation identifier. `PP-AI-003` checks the category list. A website with neither setting needs no change.
Duplicate and externally supplied settings require separate review. Verify actual ingestion in Azure.

`PP-SEC-005` warns about a literal `AccountKey` in `FileStorage/CloudStorageAccount` or
`WebFiles/CloudStorageAccount`. Reports omit the value. Application Insights instrumentation identifiers
are separate from storage credentials.

### Azure Logic Apps and HTTP actions

The flow checks also inspect inline `Microsoft.Logic/workflows` definitions in
[Azure Resource Manager templates](https://learn.microsoft.com/en-us/azure/logic-apps/logic-apps-azure-resource-manager-templates-overview).
The top-level `resources` collection can be an array or a map keyed by symbolic name. Each workflow has its own
action names and shares the file's inspection budgets. A definition, action collection or trigger collection supplied
by a deployment expression leaves coverage incomplete. The analyzer does not evaluate ARM expressions, expand
linked templates or verify a deployment.

For HTTP actions, `FLOW-SEC-002` warns about literal
[Functions](https://learn.microsoft.com/en-us/azure/azure-functions/function-keys-how-to) `x-functions-key` and
[API Management](https://learn.microsoft.com/en-us/azure/api-management/api-management-subscriptions)
`Ocp-Apim-Subscription-Key` headers. `FLOW-SEC-003` flags dynamic values when secure input logging is unspecified.

`content.fetchxml-unbounded` reports a FetchXML query without a result bound. `count` bounds it, and so does `top`
outside a portal. In a portal source `top` bounds nothing: the portal never applies it, so the query returns every
matching row. A portal source is a Liquid source or script of a portal root, of an export with its website record, or of
a portal record field; server logic code is not one.

## Literal credentials

An export often holds secrets that somebody typed into a default value. These rules report them as warnings:

| Rule           | Where                                                                                                                                                           |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DV-ENV-001`   | The default value and each current value of an environment variable, and the `EnvironmentVariables` in the settings files of all configured deployment profiles |
| `FLOW-SEC-002` | The inputs of flow actions and triggers                                                                                                                         |
| `FLOW-SEC-005` | Flow parameter defaults, `trackedProperties`, connection references, and the parameter values of a Logic App resource                                           |

A literal counts for one of these reasons:

- **Its name.** The name of a variable, a flow parameter or a tracked property has a whole word for a credential. Words end at
  a change of case, a digit and any other character that is not a letter: `x_ClientSecret`, `x_apikey`, `x_OrdersAppKey`,
  `x_appsec`, `x_SasToken` and `x_DbPwd` count, and `x_Secretariat`, `x_TokenLifetime`, `x_TranslationKey` and `x_TimeoutSec`
  do not. The type Secret or SecureString counts like such a name. In action inputs a few exact names count everywhere, such
  as `password` and `authorization`, also behind a path as in `body/password`. The word rule applies to the headers, body,
  queries and authentication of an HTTP request, the body and headers of a child flow, the parameters of a connector action,
  and the value of a flow variable, by the name of the variable. Lists and nested members count by the name of their parent.
- **Its form**, whatever the name is: an address with a password, a signature (`sig=`), a key (`code=`, `subscription-key=`,
  `api-key=`) or a token (`access_token=`), a connection string with `AccountKey=`, `SharedAccessKey=`, `Password=` or
  `ClientSecret=`, a bearer or basic credential, a JSON Web Token, a private key, and a JSON object or list as text that has
  a literal under such a name.
- **Its form under an ordinary name.** `code`, `key`, `sig` and `signature`, the query parameters `invitation`,
  `invitationcode` and every one that ends with `token`, and the members for paging have ordinary values too, so the value
  has to have the form of a generated key. That is one rule for a member of JSON or of a flow input where the word rule
  applies, for a pair such as `{ name: code, value: … }` and for a query parameter. Percent encoding is removed first. The
  form is either 32 or more hexadecimal digits, with a letter and a digit among them, or a text of letters, digits and
  `+ / - _ . ~`, with or without `=` at the end, that has capitals, small letters and digits. This second form needs 32
  characters in a member or pair, 20 when the same object has an address in a member such as `url`, `uri`, `endpoint` or
  `host`, 20 in a query parameter `key` or one that ends with `code`, and 8 in any other. A date, a readable name with up to
  two short numbers in a word (`OrderStatus2030`, `page-0002`, `ORDER-STATUS-CHANGED-2`) and a shorter key of one letter
  case only are not reported there.
- **A GUID** counts as a credential under a name that means one and nothing else: `secret`, `client_secret`, `sas`, `apikey`
  and every name that ends with `token`, such as `access_token` or `authToken`, except those for paging. It is an ID under
  `key`, `sig`, `signature`, `code`, `invitation` and `id`. The names for paging are those that end with `pageToken` (also
  `nextPageToken`), `continuationToken`, `skiptoken` or `deltatoken`, also with `_` or `-` before the last word. They say
  where a list goes on, so a value there counts only with the form of a generated key. Under any other name that ends with
  `token`, an ordinary text such as `required1` counts in a member or pair, where it can be a typed password, and not in a
  query parameter, where it is often a plain marker.

A default counts also when a current value replaces it, because it stays in the export. These are not findings:

- The name of another variable, and an expression.
- A Key Vault reference: `@Microsoft.KeyVault(…)`, or the address of a secret on `vault.azure.net`, `vault.azure.cn` or
  `vault.usgovcloudapi.net`.
- A placeholder that holds a name, such as `${API_KEY}`, `$(ApiKey)`, `#{ApiKey}#`, `[the key]` or `<your key>`. A random text
  or one with symbols in such brackets is a finding.
- A masked value such as `****` and a switch such as `true`.

The name of a secret, such as `orders-app-client-secret`, is a finding under a name for a credential, because nothing tells it
from a passphrase. [Accept a known finding](#findings-and-gates) with its count.

The finding names the file, the place and the form, such as "Variable 'x_StartFlowUrl', default value: an address with a
signature", and no part of the value. A name in the place that itself looks like a credential is shown as `<key>`. Replace the value, and rotate it when it was real: it stays in the history of the
repository.

A settings file of a deployment profile that cannot be read, or that has no `EnvironmentVariables` list, is reported as
`DV-SOURCE-001` and makes the analysis incomplete, which fails a run with a threshold or a chosen rule.

Files beside those of the profiles are read too, such as the values of an environment without a profile: each JSON or YAML
file in the same folder whose `EnvironmentVariables` is a list of rows with a `SchemaName`. Any other file there is ignored.

A file is never left out of this by a setting. To accept the findings of one file, write one
[accepted finding](../mirage/docs/accepted-findings.md) with `code: DV-ENV-001`, the `file` and their `count`. One more finding
in the file opens all of them again; a replaced value with the same count does not. Do not accept a file that must not be in
the source: remove it, and rotate its values.

Not read for literal credentials: value files in a folder that no profile uses, the `pages` and `connectionReferences` files
of deployment profiles, the parameters of an Azure Resource Manager template, literals that an expression puts together from
parts, a credential under a name without such a word and without a known form, canvas apps, plug-in and script code, and
connector definitions. Site settings have rules of their own, `PP-SEC-003` and `PP-SEC-005`.

## Bounded local inventory

Default ceilings, shared by all roots: 128 roots; 50,000 files, directories, records, content units and
findings; 100,000 directory entries; 2 MiB per file; 64 MiB processed in total. Reads are
descriptor-based and confined to their roots.

A site with larger sources raises the ceilings it needs, in the catalogue (`sites.<id>.analysis.limits`,
for example `files: 80000`) or for one run (`--analysis-limit files=80000`, repeatable; it overrides the
catalogue). The names are `roots`, `files` (also records, content units and findings), `directories`,
`entries`, `fileBytes`, `archiveBytes` and `totalBytes`. The maximums are 1,024 roots, 500,000 files and
directories, 5,000,000 entries, 64 MiB per file, 128 MiB per archive and 1 GiB in total. The archive
ceiling follows `fileBytes` unless set separately. It applies to containers including nested `.msapp`
files. Their individual members still use `fileBytes`. Larger values are refused before any source is read. API callers pass `limits` (lower or higher, up to the same maximums). The report lists every
ceiling that differs from its default in `coverage.limitOverrides` (`{ limit, value, default, source }`),
and a source tree that exhausts a ceiling, raised or not, is incomplete with the ceiling named in
`coverage.exhaustedLimits` and in each skipped entry's reason.

For example, to inspect a Solution with 20 MiB XML and a 35 MiB packed Canvas app, allow space for
both the archive and its inflated members in the total budget. The catalogue settings also control
[Mirage Solution inventory](../mirage/docs/bootstrap-and-sources.md#solution-inventory).

```yaml
defaults:
  analysis:
    limits:
      fileBytes: 25165824
      archiveBytes: 37748736
      totalBytes: 134217728
```

The extension of a file decides how it is read. An export names a web file after its record, which often has no
extension. The type then comes from the metadata of the web file (`<name>.webfile.yml`, or `powerpagecomponent.xml`):
the attachment's file name, then its MIME type, then the partial URL. Scripts, style sheets and HTML are read; another
type, such as a picture, is left out. Text whose type nothing names is listed in `coverage.skipped` with the reason
`unknown-web-file-type`, and the report is incomplete: it may be a script. Give such a web file a name with an
extension. A file in `web-files` without metadata is left out as before. The script of a server logic in a Solution
(`filecontent/<name>.sl`) is read as a script that runs on the server.

With several roots, a file is labelled relative to the roots' common folder (a project file does not
count); a root nested in another is read as its own root; a root outside that folder, or roots without
one, use a `<root id>/` prefix.

Solution ZIP, Canvas `.msapp` and mobile-extension packages are inspected in memory, never extracted:
member paths, CRCs, counts and inflated sizes are checked, compressed and inflated bytes share the
budget, and nesting stops at three archive levels. Larger or unsupported packages are incomplete; supply
unpacked sources. A package refused for size or member count names the analysis ceiling it exceeded
(`file-size-limit`, `archive-size-limit`, `entry-count-limit`, `total-size-limit`), or
`archive-reader-limit` past the package reader's own ceiling (10,000 members, 256 MiB inflated); malformed,
encrypted or ZIP64 packages are `unreadable-or-unsupported-archive`. When an unpacked Canvas source (`Src/*.pa.yaml`) has the same unique name as a
Solution's packed app (the folder name, case-insensitive; see [Canvas apps](../mirage/docs/canvas-apps.md)),
the packed copy is listed under the Canvas domain's `superseded` instead of being inspected.

Hidden state, discovery files, dependencies, deployment-profile directories and build outputs are
excluded; `.powerpages-site` is the export-source exception. Dependencies are `node_modules` and
restored NuGet packages (a folder that holds a `.nupkg`, as `packages.config` restores and the
global packages folder keep one); an authored folder named `packages` is inventoried. Build outputs
are `bin`, `obj`, `dist`, `build`, `out`, `coverage`, `artifacts`, `logs`, `metrics` and `tmp`,
except under exported portal content folders. Links/junctions, unreadable or unsupported
sources, parse failures, unknown source-only inputs and exhausted budgets are explicit gaps. Ribbon
definitions, formula definitions, web resource content, Custom API request parameters and response
properties, and table chart definitions are recognized without rules. The same applies to
`PluginAssemblies/ServiceEndpoints.xml` when its `ServiceEndpoints` collection is empty or contains
only `ServiceEndpoint` elements. The analyzer checks the XML structure without validating endpoint
bindings or contacting endpoints. These files appear under limitations and do not make inspection
incomplete. Malformed files and unsupported collection shapes still leave a gap in coverage.
Deployment-profile syntax is checked separately by
`lense doctor --lint-profiles`.

`complete` means bounded supported-source inspection finished, not that every compiler, security,
accessibility or runtime check passed. `sourceDigest` fingerprints the paths and bytes actually
processed; partial input gives a partial fingerprint, never a deployment receipt.

## API

```js
import { analyzeProject, analysisRules, analysisCapabilities } from 'paqvilo/lense';

const report = analyzeProject('/absolute/project', {
  failOn: 'warning',
  failOnRules: ['DV-ENV-001'],
  limits: { fileBytes: 1024 * 1024 },
  sourceRoots: [{ id: 'solution-1', path: '/absolute/solution', kind: 'solution' }],
});
```

`sourceRoots` adds separately declared sources; root IDs must be unique. `failOnRules` are the rules whose findings fail the
report at every `failOn`. `settingsFiles` are the settings files of deployment profiles, as `{ file, path, text }`.

## Extending coverage

Keep inventory, pure domain rules, diagnostics, presentation and operation evidence separate. A rule
needs an actual source contract, positive cases, valid negative controls, malformed/partial input and
redaction tests; native or official-package proof is required before claiming parity. Project policy owns
intended public access, routes, exceptions and business expectations. External results (SARIF, compiler
or Solution Checker output, runtime/accessibility evidence) must keep their original severities, errors,
skips and tool/input versions. `pac solution check` uploads a solution, so it stays a separate explicit
operation.

The [provenance catalogue](../lense/analysis/sources.mjs) identifies upstream inputs. Task-specific
reviews and evidence belong under ignored `.paqvilo/`.
