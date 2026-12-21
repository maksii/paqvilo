# Release notes

## 1.0.0

### Upgrade an existing project

Use Node.js 26.13.1 or a newer 26.x release. An existing `^0.9.x` dependency will stay on that line until you
change the range. From the folder containing your project's `package.json`, run the following commands after the
1.0.0 package is published.

```sh
npm install --save-dev paqvilo@^1.0.0
npx --no-install paqvilo doctor --setup --browser msedge
```

Use `--browser chrome` for Chrome. Commit the manifest and lockfile together. Check the intended export, environment
and profile in [Setup](setup.md) before starting a preview. If you use [Docker](docker.md), update any image tag
pinned to the old version. For a prerelease build, follow [branch packages](branch-packages.md).

### What changed

- **Project setup.** Choose export folders, check prerequisites and recover an unfinished configuration on a
  narrow or wide screen. Locked defaults and shared settings stay intact when you edit an individual profile.
  [Select existing worktrees](configuration.md#choose-an-existing-checkout-for-each-environment) per environment
  for the portal, Solution exports and plug-in builds. Paqvilo reads local edits and leaves each branch in place.
- **Lense.** Inspect a selected element, compare sources and return to the originating control with the keyboard.
  Each panel tab keeps its own search. The [Lense guide](lense.md) explains when a change can be applied in the
  browser and when it needs deployment. Actions on a live portal can still change live data.
- **Local data presets.** In a Mirage Power Pages preview, open **Tweaks → Data presets** to find and review a
  preset. **Apply now** replaces the sections it supplies for everyone using that runtime. Check
  [where edits are saved](../mirage/docs/sim-administration.md#data-presets) before switching.
- **Mirage administration.** Follow a request in [Activity](../mirage/docs/tracing.md) and check the steps behind a
  permission decision. Open queue or outbox details on demand. Changing views no longer lets an earlier
  response replace your current selection. [Switch several rules](../mirage/docs/sim-administration.md#switch-declarative-rules-together)
  in one request. Persisted runtimes can undo the latest batch after a restart. In dry-run mode, undo before stopping.
  Use `PATCH /_sim/api/environment/variables` to set and clear multiple overrides in one reload.
- **Shared organizations.** [Startup profiles](../mirage/docs/data-packs.md#startup-profiles) apply each dataset
  once across portals. Each slice can register plug-in rules, record its provenance, patch existing records,
  refine persona groups and grant permissions to its own website alongside exported rules.
- **Local services.** Portal profiles and [standalone projects](../mirage/docs/standalone-organization.md#companion-services)
  can start trusted companions on free loopback ports. A companion and CLR plug-ins can share a temporary
  local Entra credential. Use [`passEnv` and `captureStderr`](../mirage/docs/data-packs.md#companion-services)
  to pass selected environment variables and diagnose startup failures. URL rewrites, operation modes,
  environment overrides and rule switches last only while the services are attached.
- **Forms, lists and queries.** Check lookup views, many-to-many subgrids and responsive forms against your
  export. Literal FetchXML `ne` and `neq` now match stored nulls in numeric, money, Boolean and choice columns.
  Distinct queries can page by cookie when the projected row keys are unambiguous. Recheck tests that assumed
  a different filter or page boundary. Ordinary portal pages use browser load timing by default. If a load handler
  depends on jQuery ready callbacks, enable
  [`mirage.compat.jqueryReadyBeforeLoad`](configuration.md#local-assets-and-compatibility).
- **Dataverse Web API.** [Create related rows](../mirage/docs/dataverse-api.md#creating-related-rows) with
  binds to a parent or an earlier sibling. Multipart batches accept LF line endings and spaces in query expressions.
  Read custom many-to-many links through the intersect entity set and change them through `$ref`.
  [Replace a note's attachment](../mirage/docs/dataverse-api.md#files-and-images) with a block upload that
  keeps the original note ID.
- **CLR plug-ins.** The default HTTP clients now refuse external destinations. Use
  [`pluginOutbound`](../mirage/docs/dataverse-plugins.md#clr-plug-in-http) to route requests to a local service.
  The service can [call back into Mirage](../mirage/docs/dataverse-plugins.md#service-callbacks-during-clr-execution)
  to obtain a token and read committed records before it replies. Each successful SDK write from an asynchronous
  step survives a later exception in that step. Synchronous steps still roll back with the parent write.
  For builds spanning repositories, list each source directory in `pluginAssemblySources`. Use a
  `{ sourceRoot: '../Plugins/src' }` entry to follow the selected checkout. A stale build diagnostic
  names the newest C# source and the affected assemblies.
- **Portal sign-in and Azure Functions.** The [contact access example](../examples/implicit-grant/README.md)
  shows how to verify a portal ID token and check a contact's current Dataverse permission. Try both the allowed
  request and the denied one locally.
- **Large projects.** [Static analysis](static-analysis.md) follows `extends` and `site` in standalone
  project files to inherit declared sources and analysis limits. It recognizes exported
  `PluginAssemblies/ServiceEndpoints.xml` as Solution metadata. Ordered queries can avoid sorting an entire table.
  Source inspection defers unused reads,
  bounds file reads and releases pending work when a session closes. See [runtime loading](../mirage/docs/runtime-performance.md).
- **Contributors.** [Local checks](../CONTRIBUTING.md#local-validation) can compare a topic against its release
  branch. If a single-branch clone lacks that history, validation explains how to fetch it before the costly jobs start.

### Recheck Web API clients after upgrading

Test portal and Dataverse clients separately. For a write, check the stored row as well as the response.
When [comparing Dataverse responses](../mirage/docs/dataverse-api.md#record-and-compare-web-api-responses),
expect generated IDs, timestamps and ETags to vary between runs.

- **Paging.** Follow the returned `@odata.nextLink`. Repeat `Prefer: odata.maxpagesize=N` on each
  [Dataverse request](../mirage/docs/dataverse-api.md#queries-and-metadata) to keep the page size stable.
  [Portal paging](../mirage/docs/dataverse-parity.md#portal-web-api-paging) depends on permissions and site
  behaviour. Use the observed settings only when you have evidence from your portal.
- **Portal code components.** Handle a rejected [table metadata request](../mirage/docs/code-components.md#table-metadata).
  Mirage now returns 403 `9004010E` by default for the host's `getEntityMetadata` request.
- **Dataverse bulk writes.** Include `@odata.type` on each standard-table target in `CreateMultiple`,
  `UpdateMultiple` and `UpsertMultiple`. A missing type on a populated target now returns 400 by default before
  any rows change. See [bulk request requirements](../mirage/docs/dataverse-api.md#records-and-bulk).
- **Appointment updates.** Send both `scheduledstart` and `scheduledend` when moving an appointment. If you
  move only the start past the end, both times move to the new start and the duration becomes zero.

## Earlier releases

The [notes for 0.9.4 through 0.9.9](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md) are preserved
with the code they describe. Use the installation requirements above when moving to 1.0.0.

## 0.9.9

[Changes and migration guidance](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md#099)
cover macOS, Docker, Power Pages compatibility and Dataverse interoperability. Check cached header and footer
expressions if they depend on the current request.

## 0.9.8

[Tracing, debugging and analysis](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md#098)
introduced summary tracing and changed source fingerprints. Recapture stale network baselines before comparing results.

## 0.9.7

[Inspect and X-ray](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md#097)
distinguish source matches from evidence of execution.

## 0.9.6

[Dataverse, model-driven and canvas apps](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md#096)
expanded local Solution support. Review which project scripts you trust before enabling model-driven extensions.

## 0.9.5

[Demo, panel and setup changes](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md#095)
include the switch to Ctrl for interacting with a page while X-ray is active.

## 0.9.4

[Project and testing changes](https://github.com/maksii/paqvilo/blob/v0.9.9/docs/release-notes.md#094)
cover project configuration, local rendering and larger datasets.
