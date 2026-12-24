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

For a standalone Dataverse or model-driven project, `--project` follows a local `extends` or `catalogue`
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

## Findings and gates

`--fail-on` is `none`, `error`, `warning` or `hint`; `analyze` defaults to `error` and `doctor` to `none`,
so doctor's operational verdict stays independent of source advice. With `error`, `warning` or `hint`, either a finding at or above the selected
level or incomplete inspection of supported sources fails the check.

Each result has a `verdict`: `ready` (complete, no finding at the threshold), `incomplete` (inspection did
not finish, whatever the threshold) or `error` (a finding reached the threshold). Text output uses it as
the report heading; a report that fails before analysis, such as a configuration error, is headed ERROR.
With `--fail-on none`, the gate reports `ready: true` even when the verdict is `incomplete`. Check `complete`
and `coverage.exhaustedLimits` before relying on a report.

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
or setting. Loose files with empty payloads still need investigation. An explicitly empty or null setting
in a supported record is valid.

Locations are exact where text/YAML positions exist. In a JSON or YAML document read as data (flows,
connectors, MCP registrations, Code Apps, package and mobile configuration, Dataverse deployment settings
and specs) a finding points at the value its `field` names, or the object that lacks it; YAML aliases and
merge keys resolve to the anchor's position. Content decoded from an embedded string (such as a flow's
`clientdata`) uses an approximate declaration anchor (`exactLocation: false`). A Dataverse XML finding
points, approximately, at the child element its `field` names, else at the owning element. Finding
IDs depend on rule and location: they are not waivers and change when source moves.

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

## Bounded local inventory

Default ceilings, shared by all roots: 128 roots; 10,000 files, directories, records, content units and
findings; 100,000 directory entries; 2 MiB per file; 64 MiB processed in total. Reads are
descriptor-based and confined to their roots.

A site with larger sources raises the ceilings it needs, in the catalogue (`sites.<id>.analysis.limits`,
for example `files: 50000`) or for one run (`--analysis-limit files=50000`, repeatable; it overrides the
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
  limits: { fileBytes: 1024 * 1024 },
  sourceRoots: [{ id: 'solution-1', path: '/absolute/solution', kind: 'solution' }],
});
```

`sourceRoots` adds separately declared sources; root IDs must be unique.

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
