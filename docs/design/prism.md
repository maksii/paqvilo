# Prism design

Prism is the Paqvilo module that connects tools to Dataverse organizations. Its first job is to run original
XrmToolBox tools on Windows, macOS and Linux, through
[Paqvilo Refract](https://github.com/maksii/paqvilo-refract), against local Mirage organizations and online environments
alike. Power Platform ToolBox (PPTB) tools are the second target; the tool views are written so that they can move into
PPTB tool packages unchanged.

This page records the architecture and the decisions behind it. The user guide is [Prism](../prism.md).

## Goals

1. **One connection manager.** A connection is a Mirage organization or an online Dataverse environment. It is defined
   once, tested once, and handed to Refract, to a PPTB tool or to any other consumer in the shape that consumer needs.
2. **Original tools, unchanged.** Refract runs the published XrmToolBox package. Prism never patches a tool and never
   claims a workflow it did not observe.
3. **Portable tool views.** A tool view depends on a small host contract, not on Prism's server. The same view runs in
   Prism's workbench and, through an adapter, inside a PPTB tool.
4. **Local first.** Everything listens on loopback. Secrets stay in environment variables or process memory, never in
   profiles, logs or Git.

Non-goals for the first release: re-implementing a tool's logic in JavaScript, distributing original packages, and
hosted-tenant qualification (Refract's own qualification still lists hosted Dataverse as open).

## Components

```mermaid
flowchart LR
    subgraph Browser
        Shell[Prism shell<br/>navigation, connections, library]
        View[Portable tool view<br/>Refract kit renderer]
    end
    subgraph Prism process
        Server[Prism server<br/>/api/prism, /api/refract/rpc]
        Store[Connection store<br/>.paqvilo/prism/]
        Broker[Token broker<br/>loopback OAuth endpoint]
        Runtime[Refract runtime owner]
    end
    Shell --> Server
    View -- transport --> Server
    Server --> Store
    Server --> Runtime
    Runtime -- spawn, readiness, stdin close --> Refract[Refract daemon<br/>serve --api-only]
    Refract -- client_credentials --> Broker
    Broker -- client_credentials --> Mirage[Mirage authority]
    Broker -.-> Online[Entra ID]
    Refract -- Web API + SOAP --> Mirage
    Refract -- Web API + SOAP --> Org[Online organization]
```

| Path                           | Responsibility                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `prism/cli.mjs`                | `paqvilo prism` commands: `dev`, `status`, `stop`, `doctor`, `connections`, `pptb`                      |
| `prism/refract-runtime.mjs`    | Locates a Refract build, starts the daemon on an ephemeral loopback port, waits for readiness, stops it |
| `prism/refract-client.mjs`     | Typed client for Refract's `/api/v1` HTTP contract                                                      |
| `prism/connections.mjs`        | The universal connection model, its store and its projections (Refract profile, PPTB connection)        |
| `prism/connection-service.mjs` | Connection lifecycle: Refract profiles, Mirage discovery and follow, observed status, locks             |
| `prism/mirage-targets.mjs`     | Discovers running Mirage runtimes that serve the Dataverse API                                          |
| `prism/token-broker.mjs`       | The loopback OAuth endpoint Refract uses for Prism-owned credentials                                    |
| `prism/rpc.mjs`                | Maps Refract worker method names to HTTP calls, so the browser speaks one protocol everywhere           |
| `prism/server.mjs`             | Loopback web server with the UI, API, RPC facade, one-use frame documents, origin and CSRF checks       |
| `prism/pptb-package.mjs`       | Writes a PPTB tool folder for one featured tool                                                         |
| `prism/ui/app.mjs`             | Prism-only UI: navigation, connection manager, tool library, workbench tabs                             |
| `prism/ui/tools/`              | Portable UI: host contract, original-tool view, kit loader, connection shapes, top-ten catalogue        |
| `prism/ui/adapters/`           | Host adapters: Prism (HTTP RPC facade) and PPTB (`toolboxAPI`)                                          |
| `prism/pptb/tool.mjs`          | Entry of a PPTB tool page                                                                               |

## Refract boundary

Refract owns the catalogue, installed packages, original sessions and the live control model. Prism owns the UI,
prompts, connection definitions and credentials. Prism locks its state folder before starting its daemon with
`serve --api-only --stop-with-stdin --no-message-auto-start --port 0 --ready-file <new file>`. It keeps Refract's data
under `.paqvilo/prism/refract/` and stops the daemon by closing its standard input. Startup requires the
`expectedPackageIdentity` and `expectedLegacyConnection` capabilities so Refract can enforce the package version,
digest and shortcut target at activation.

The renderer for original controls lives in Refract and takes its data through injected callbacks. Prism serves
`live-controls.js`, `live-dialogs.js`, `live-affordances.js` and `live-controls.css` from the selected build's `wwwroot`
so the renderer matches the daemon's control contract. Prism and PPTB theme those controls with CSS custom properties.

### One protocol for every host

Refract has two consumer protocols: the HTTP API and the PPTB-compatible JSON-RPC worker (`rpc-stdio`). PPTB tools can
only use the worker, through `toolboxAPI.workers`. Prism's browser code therefore speaks the worker's method names
(`refract/sessions/open`, `refract/sessions/event`, ...) everywhere:

- In Prism, `POST /api/refract/rpc` carries `{ method, params }` and `prism/rpc.mjs` maps each method to the HTTP route.
- In PPTB, the adapter forwards the same call to the Refract worker.

Refract's worker now also carries the session methods the renderer needs beyond the original worker set (paint, grid
images, list paint, embedded browser, saved files, clipboard, duplicate and legacy launch), so both hosts offer the same
surface. A host still reports `supports(method)`, and a view hides what an older worker cannot do.

The worker also requires `refract/plugins/approve` with the exact package identity and SHA-256 before an open. Prism's
facade enforces the same consent step, so a view written for Prism already follows PPTB's consent flow.

## Connections

A Prism connection is one record, stored without secrets in `.paqvilo/prism/connections.json`:

```json
{
  "id": "6f0c…",
  "name": "Mirage · portal",
  "kind": "mirage",
  "environment": "local",
  "url": "http://127.0.0.1:53124",
  "auth": { "type": "mirage-application", "tenantId": "…", "clientId": "…" },
  "mirage": {
    "adminUrl": "http://127.0.0.1:53000",
    "site": "portal",
    "stateFile": "/project/.paqvilo/mirage/portal.json",
    "projectFolder": "/project"
  },
  "refract": { "connectionId": "46d0…" }
}
```

| `kind`      | `auth.type`          | Credential source                                                                          | Refract profile                      |
| ----------- | -------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------ |
| `mirage`    | `mirage-application` | A secret Prism issues through the running simulator's `/_sim/` API, held in memory         | `oauth` against Prism's token broker |
| `mirage`    | `client-secret`      | A named environment variable matching `dataverse.applications[].secretEnvironmentVariable` | `oauth` against Prism's token broker |
| `dataverse` | `browser`            | Refract's MSAL sign-in in the system browser or an Edge/Chrome profile                     | `browserOAuth` + `browser`           |
| `dataverse` | `device-code`        | Refract's device-code flow                                                                 | `deviceOAuth`                        |
| `dataverse` | `client-secret`      | A named environment variable                                                               | `oauth` against Prism's token broker |

`environment` is one of `local`, `dev`, `test`, `uat` or `prod`. The shell colours each connection by environment, and a
tool that can write asks for confirmation before it opens on `prod`.

### Token broker

Refract reads a client secret from its own environment, and that environment is fixed when the daemon starts. Prism
does not restart the daemon when a connection is added. Instead every Prism-credentialed Refract profile uses
Refract's existing `oauth` mode with:

- `tokenEndpoint`: `http://127.0.0.1:<prism>/_prism/oauth/<connection id>/token`,
- `clientId`: initially the Prism connection id, rotated when the credential binding changes,
- `clientSecretEnvironmentVariable`: `PAQVILO_PRISM_BROKER_KEY`, a random key Prism puts in the daemon's environment.

The broker checks the key in constant time, then obtains a token from the connection's real authority (the Mirage token
endpoint with `client_credentials`, or Entra ID for an online client-secret connection) and returns it as an OAuth token
response. Refract's own token cache, refresh margin and error handling apply unchanged, and the daemon never sees the
upstream secret.

### Mirage targets and status

`connection-service.mjs` owns the connection lifecycle. Every five seconds it reads Mirage's discovery files in the
watched folders (the working folder, each `--mirage-dir`, the project folder of every connected runtime and folders
added in the UI, kept in `.paqvilo/prism/watch.json`). It reads the site from discovery and confirms the state file
identity and Dataverse configuration through `GET /_sim/api/status`. Prism follows a runtime across port changes only when its identity
matches. It does not attach to a different runtime reusing an old administration address.

For a local authority, Prism registers a `Paqvilo Prism` application through `POST /_sim/api/dataverse/applications`.
It uses the returned `secretId` or an unchanged application `PATCH` on older hosts to identify the secret for cleanup.
Prism holds the secret in memory and requests deletion on stop. A reset runtime gets a new registration.
Linked organizations use an existing application on their shared local sign-in server.

Status is observed, never assumed: `ready` after a WhoAmI through Refract, `signin` for an interactive connection not
signed in during this run, `offline` for a stopped runtime, `error` with a readable reason (an unset secret variable is
caught before any request), `unchecked` before the first check. One lock per connection serializes checks, polls,
edits and removal. A change to the organization or credentials replaces the Refract profile so a pending operation
cannot inherit a new target. Prism rolls back rejected changes.

### Projections

`connections.mjs` turns a Prism connection into:

- a Refract connection profile (created or patched through `/api/v1/connections`, id kept in `refract.connectionId`);
- a PPTB-style connection object for the PPTB adapter (see [PPTB](#pptb));

## UI

### Navigation

| Area        | Purpose                                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------------------------- |
| Home        | Getting started, default connection, discovered runtimes and installed tools                                  |
| Tools       | Featured top-ten tools with qualification notes, then the full XrmToolBox catalogue; install, update, consent |
| Connections | Add, test, edit and remove connections; discover Mirage runtimes; environments of an online organization      |
| Workbench   | Open tool tabs, each bound to a connection, with switch, close and force close                                |
| Settings    | Refract health, location, data directory, watched folders, diagnostics and theme                              |

The shell reuses Paqvilo's workspace UI kit (`mirage/admin/ui-kit.css`, `shell.css`) so Prism looks like the
simulator and setup workspaces.

### Portable tool views

A tool view is an ES module with no build step:

```js
export default {
  id: 'fetchxml-builder',
  packageId: 'Cinteros.Xrm.FetchXmlBuilder',
  mount(target, host) {
    // host.refract.call(method, params) — Refract worker methods
    // host.connections.active(), host.connections.onChange(fn)
    // host.ui.notify(), host.ui.confirm(), host.files.save(), host.clipboard, host.theme, host.settings
    return { unmount() {} };
  },
};
```

The `host` object mirrors the parts of PPTB's `toolboxAPI` a view needs, so the PPTB adapter is a thin mapping. The
default view is the original tool rendered with Refract's kit, wrapped in Prism chrome:

- connection pill coloured by environment, and a per-tab connection switch (rebind);
- the tool's own Settings, About, Help and Issues commands;
- dialogs, file pickers, saved files and clipboard routed through `host`;
- measured layout reported to the original tool so it fills the tab;
- per-tool notes from Refract's qualification ledger and a write warning for tools that change data.

### Top ten

The featured list is Refract's top-ten checkpoint, pinned to the qualified releases: FetchXML Builder, Plugin
Registration, Plugin Trace Viewer, Ribbon Workbench, Early Bound Generator, Bulk Data Updater, SQL 4 CDS, WebResources
Manager, Data Transporter and Metadata Browser. Each entry records the package, the qualified version, whether the tool
writes data, whether its licence needs acceptance, and the open coverage Refract reports.

## PPTB

Reviewed against PPTB Desktop 1.2.8 (`@pptb/types` 1.2.8) and its sample tools.

| PPTB contract                                                                                                                                                                                                     | Prism decision                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A tool is a folder with `package.json` (`displayName`, `description`, `license`, `contributors`, `configurations.repository` and `readmeUrl`) and `dist/index.html`, loaded in a `BrowserView` with a strict CSP. | `paqvilo prism pptb` writes that layout. The generator writes JavaScript modules with .js extensions and updates their imports for PPTB’s MIME handling.                                   |
| Hosts reach tools only through `window.toolboxAPI` (Electron `contextBridge`); tools see a credential-free connection (`id`, `name`, `url`, `environment`).                                                       | `pptb-host.mjs` maps `toolboxAPI` to the host contract; `connection-shape.mjs` maps PPTB's connection to a tool connection and back.                                                       |
| .NET workers are NuGet tools declared in `pptb.config.json` (`kind: dotnet-tool`, `net8.0`–`net10.0`), started with JSON-RPC over stdio and reached with `toolboxAPI.workers.connect`.                            | The package references the native `Paqvilo.Refract` tool. Its .NET 10 launcher runs a bundled self-contained .NET 11 worker.                                                               |
| PPTB never gives a tool its tokens.                                                                                                                                                                               | Refract signs in itself: the adapter matches the PPTB connection to a Refract profile by organization URL. A PPTB-owned credential would need the request broker Refract's plan describes. |
| Native execution needs consent per tool and worker package.                                                                                                                                                       | The view asks for Refract's second, per-package consent (`plugins/approve`) before the first open, exactly as in Prism.                                                                    |

Prism could also host PPTB web tools itself later: PPTB's VS Code extension shows the postMessage form of the same API
(`pptb:request` / `pptb:response` / `pptb:event`), which a Prism page could serve over Prism connections. That is not
built.

Local checks cover the packaged worker through the PPTB 1.2.8 worker manager on macOS ARM64. The packaged
Metadata Browser page also ran against the real `rpc-stdio` worker with a simulated host. Browser tests exercise
changes to both connection slots. Full Electron installation, the desktop page policy and hosted sign-in remain open.

## Security

- Prism, Refract and the broker bind to `127.0.0.1`. Prism checks `Host`, the socket and `Origin` on every request.
- The address Prism prints carries a per-run access key. The first visit exchanges it for an `HttpOnly`,
  `SameSite=Strict` cookie, and every `/api/` route requires that cookie, so another local process or user cannot read
  the CSRF token or drive the API. State-changing calls also need the per-run CSRF token and the own `Origin`.
- Original code runs with the user's operating-system permissions. Prism shows the package identity, version and
  SHA-256 and asks for consent before the first open, and asks again when the digest changes. Opens, duplicates and
  tool-to-tool launches are all gated; after a session opens, Prism checks the package it actually runs and closes it if
  the approval was revoked meanwhile or the package changed. A launch Prism cannot resolve to one installed package is
  refused.
- Prism starts Refract with `--no-message-auto-start`, so a tool's message cannot open another, unapproved tool.
- Licence acceptance is a separate, explicit step.
- Secrets never reach the browser, profiles or logs. Mirage secrets live in Prism's memory and are deleted from the
  simulator on stop; others stay in named environment variables and are sent only to a loopback or Microsoft Entra
  authority, checked both when a connection is saved and where the token request leaves (a Mirage connection's own
  address must be loopback, since it is its authority). Mirage administration requests, including application
  registration and secrets, go only to loopback addresses. The Refract daemon gets an allowlisted environment (paths, locale, display, proxy, .NET), not Prism's.
- The main page allows scripts from Prism only. The Refract kit requests a short-lived URL for each scripted
  document. Prism serves it once to a sandboxed frame with an opaque origin. Ribbon Workbench's page runs on
  Refract's own loopback origin, which `frame-src` allows.

## Delivery plan

| Step                                                                                                                         | State                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 1. Foundation: runtime owner, Refract client, connection store, token broker, Mirage discovery, server, CLI                  | Built; synthetic regressions in `test/prism-*.test.mjs`                                   |
| 2. Shell UI: navigation, connection manager, tool library with consent and licence steps                                     | Built; checked by hand against Mirage                                                     |
| 3. Workbench: portable view on Refract's kit, Prism chrome, top-ten catalogue                                                | Built; Metadata Browser exercised against Mirage                                          |
| 4. Refract: themable kit stylesheet, worker methods for the renderer                                                         | Built in paqvilo-refract                                                                  |
| 5. PPTB adapter and package                                                                                                  | Built and checked with a worker manager and simulated host                                |
| 6. Qualification of each top-ten tool from Prism against Mirage, then online                                                 | Local Metadata Browser and FetchXML Builder checks passed. Broader coverage remains open. |
| 7. Per-tool surfaces: Prism-native panes over the original controls (for example a FetchXML editor beside the original tree) | Open                                                                                      |
| 8. .NET 10 Refract launcher for PPTB                                                                                         | Built and checked locally in Refract                                                      |
