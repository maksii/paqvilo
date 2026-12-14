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
- **Lense.** Inspect a selected element, compare sources and return to the originating control with the keyboard.
  Each panel tab keeps its own search. The [Lense guide](lense.md) explains when a change can be applied in the
  browser and when it needs deployment. Actions on a live portal can still change live data.
- **Mirage administration.** Follow a request in [Activity](../mirage/docs/tracing.md) and check the steps behind a
  permission decision. Open queue or outbox details on demand. Changing views no longer lets an earlier
  response replace your current selection. [Switch several rules](../mirage/docs/sim-administration.md)
  in one request and undo the latest batch even after a restart.
- **Forms, lists and queries.** Check lookup views, many-to-many subgrids and responsive forms against your
  export. Literal FetchXML `ne` and `neq` now match stored nulls in numeric, money, Boolean and choice columns.
  Distinct queries can page by cookie when the projected row keys are unambiguous. Recheck tests that assumed
  a different filter or page boundary.
- **Dataverse Web API.** [Create related rows](../mirage/docs/dataverse-api.md#creating-related-rows) with
  binds to a parent or an earlier sibling. Multipart batches accept LF line endings and spaces in query expressions.
  Read custom many-to-many links through the intersect entity set and change them through `$ref`.
- **CLR plug-ins.** The default HTTP clients now refuse external destinations. Use
  [`pluginOutbound`](../mirage/docs/dataverse-plugins.md#clr-plug-in-http) to route requests to a local service.
  If that service needs to call Mirage, it must acknowledge the request before making the callback.
- **Portal sign-in and Azure Functions.** The [contact access example](../examples/implicit-grant/README.md)
  shows how to verify a portal ID token and check a contact's current Dataverse permission. Try both the allowed
  request and the denied one locally.
- **Large projects.** Ordered queries can avoid sorting an entire table. Source inspection defers unused reads,
  bounds file reads and releases pending work when a session closes. See [runtime loading](../mirage/docs/runtime-performance.md).
- **Contributors.** [Local checks](../CONTRIBUTING.md#local-validation) can compare a topic against its release
  branch. If a single-branch clone lacks that history, validation explains how to fetch it before the costly jobs start.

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
