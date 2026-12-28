# Prism

Prism runs original XrmToolBox tools on Windows, macOS and Linux, against Mirage organizations and online Dataverse
environments, through [Paqvilo Refract](https://github.com/maksii/paqvilo-refract). Refract loads the published tool
package unchanged in a .NET 11 worker; Prism manages connections, asks for consent and renders the tool's live controls
in its workbench. The same tool views can be packaged as Power Platform ToolBox (PPTB) tools.

Prism is a preview. The ten featured tools are pinned to the releases that Refract's
[qualification tests](https://github.com/maksii/paqvilo-refract/blob/main/docs/qualification/README.md) run, against
local fixtures. Most of their workflows are not verified against online Dataverse, and the rest of the catalogue is not
tested. Each tool card links to its evidence and lists what is still open.

The design and its decisions are in [Prism design](design/prism.md).

## Requirements

- A Refract build: a [paqvilo-refract](https://github.com/maksii/paqvilo-refract) checkout where you ran its
  [publish and stage steps](https://github.com/maksii/paqvilo-refract#run), or a Refract publish folder.
- The staged XrmToolBox host Refract reports in `doctor` (`originalHostAvailable`).
- The complete renderer kit in `wwwroot` and a build reporting both `expectedPackageIdentity` and
  `expectedLegacyConnection` in its enabled capabilities.
  This lets Refract check the exact package you approved before starting a tool. Republish older builds before use.

```sh
paqvilo prism doctor --refract ../paqvilo-refract
```

Set `PAQVILO_REFRACT` instead of passing `--refract` each time. `--refract-host` or `PAQVILO_REFRACT_HOST` selects
another staged host folder.

## Start

```sh
paqvilo prism dev --refract ../paqvilo-refract --open
```

Prism starts its own Refract daemon on a free loopback port, keeps Refract's packages and profiles under
`.paqvilo/prism/refract/` and prints its address. It listens on `127.0.0.1:8797` when that port is free, so the browser
keeps your default connection, theme and tool settings from one run to the next; `--port` picks another. The address
carries this run's access key: open it as printed (or use `--open`); the first visit exchanges the key for a browser
cookie, and the API refuses any browser or local process without it. `paqvilo prism status` prints the address again.

Ctrl+C stops Prism and the daemon. `paqvilo prism status` and `paqvilo prism stop` find an instance started from the same
`--state` folder (default `./.paqvilo/prism`); `stop` waits until it has exited. A start after a crash ends the Refract
daemon the crashed instance left behind. After a restart, open the new address from `paqvilo prism status` to authorize the browser again. Keep `.paqvilo/` out of Git.

| Page        | What it does                                                                                                |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| Home        | The default connection and its status, runtimes waiting to be connected, your installed tools               |
| Tools       | Installed tools, the ten most downloaded at the versions tested with Refract, the full XrmToolBox catalogue |
| Connections | Mirage runtimes found on this computer and your connections, each with the status Prism last observed       |
| Workbench   | One tab per open tool, each with its own connection                                                         |
| Settings    | Versions, state folder, theme, the folders Prism watches for Mirage, diagnostics to copy                    |

To run Prism in a container, see [Docker](docker.md#prism).

## Connections

A connection is a Mirage organization or an online Dataverse environment, with an environment type (Local,
Development, Test, UAT, Production) shown as a colour everywhere the connection appears. Production is red, and a tool
that changes data asks before it opens on it or is switched to it.

**New connection** offers five ways in:

| Way in                                | What happens                                                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local Mirage organization             | Choose a running runtime. Prism registers its own app unless another runtime handles sign-in.                                                                       |
| Dataverse with browser sign-in        | Enter the environment URL; **Save and sign in** opens Microsoft sign-in in the system browser or an Edge or Chrome profile, then checks the connection with WhoAmI. |
| Import a connection string            | Paste an XrmToolBox or SDK connection string. Prism fills in the form; a secret in the string is never kept, so you name the environment variable that holds it.    |
| App registration with a client secret | Tenant, application id and the environment variable holding the secret, in the shell that runs Prism.                                                               |
| Device code                           | Prism shows a code to enter at Microsoft's device sign-in page, on any device.                                                                                      |

Every connection shows what Prism last observed, with its age: **Connected**, **Sign-in required**, **Not running** (a
Mirage runtime that stopped), **Needs attention** with the reason (for example an unset secret variable or an address
that does not answer), or **Not checked yet**. Prism checks every connection when it starts and after each change;
**Check now** in a connection's ⋯ menu checks it again. A browser or device sign-in lasts until Prism stops.

**Found on this computer** lists Mirage runtimes running in the folders Prism watches: the folder it started in, every
`--mirage-dir`, the folders of runtimes you connected and folders you add with **Watch a folder** (or in Settings).
Prism matches a connection to its runtime by the runtime's state file, so a runtime that restarts on new ports is
followed without any action, and a stopped one shows **Not running** until it comes back.

If a Mirage organization uses [another runtime for sign-in](../mirage/docs/dataverse-api.md), **Connect** opens
the app registration form. Check that **Sign-in authority** shows the local sign-in server URL followed by the
tenant ID. Enter the ID of an app registered in both runtimes and the name of the environment variable holding
its secret. Prism requests a token from that authority for the selected organization. If the sign-in server moves,
update **Sign-in authority** in **Edit**.

The **default connection** in the top bar is where new tools open; Prism never picks one silently when you have more
than one. Each open tool keeps its own connection: switch it from the connection pill in the tool's bar. **Open** on
the Tools page has a menu to open a tool on another connection. When an original tool asks for a second or target
organization (Data Transporter, for example), the tool's bar asks you to pick one.

Prism stores connections in `.paqvilo/prism/connections.json` without secrets: a client secret stays in the named
environment variable, and the secret Prism issues for a Mirage app stays in Prism's memory, is issued again on the next
start and is deleted from the simulator when Prism stops. Secrets never reach the browser or Refract's profiles;
Refract asks Prism's loopback token broker for each token, and a secret is only ever sent to a loopback or Microsoft
Entra sign-in address.

## Tools

Install a featured tool at its tested version, or any catalogue tool. Refract downloads the published package and
checks its digest. A tool whose licence needs acceptance (Ribbon Workbench) asks first.

The first time a package version opens, Prism shows its id, version and SHA-256 and asks you to approve running it:
original tools run with your operating system permissions. An approval covers exactly that version and digest; revoke it
from the tool's ⋯ menu under **Tools → Installed**, which also closes its open tabs.

In the workbench, each tab has one bar: the tool's name (its details, test report and digest), its connection, help,
saved files and a ⋯ menu with the tool's own settings, **Reload controls**, **Close tool** (the tool may ask first) and
**Force close**. Confirming a forced close can discard unsaved work. When supported, **Duplicate tab** starts
a separate instance, **Tool clipboard** lets you transfer text and F5 invokes the original tool shortcut.
Prism warns before opening on or switching to Production or an unknown environment unless the exact release and
archive match a featured tool classified as read-only. For example, FetchXML Builder can save and publish views.
If a tool cannot start, the bar says why and offers **Try again**. Tools keep running in Refract when
the page reloads and come back as tabs.

If another window changes the connection, reload Prism before continuing. Finish any connection dialog in the
window that started the switch. If that window has been reloaded and the dialog is still blocking the tool, use
**Force close** and reopen the tool. Unsaved changes can be lost.

## PPTB packages

```sh
paqvilo prism pptb --tool fetchxml-builder --out ./pptb-fetchxml-builder --refract ../paqvilo-refract
```

Use a new or empty output directory. The generated folder contains the tool manifest, `pptb.config.json` and the
portable view under `dist/`. The page uses PPTB's worker API, connection slots, notifications, files, settings and theme.

For a local PPTB 1.2.8 developer build, follow the
[Refract worker instructions](https://github.com/maksii/paqvilo-refract/blob/main/docs/pptb-integration.md#local-pptb-worker-package).

1. On the target platform, run `python3 tools/Refract.Pptb/pack.py` in the Refract checkout **before** generating
   the Prism folder. The generator reads `artifacts/pptb/pptb.config.json`. A standalone publish defaults to
   `Paqvilo.Refract` 0.9.9 on the current platform. The .NET 10 launcher starts the bundled .NET 11 worker.
2. Run Refract's standalone `doctor` without `--data` or `--host`. Stage the original XrmToolBox host in the default
   host directory it reports. Set `PPTB_DOTNET_LOCAL_NUGET_FEED` to the canonical absolute path of
   `artifacts/pptb` for the developer build.
3. Configure one matching Refract profile for each organization selected in PPTB, including any secondary connection.
   Refract signs in separately. Review the worker and original package approvals before opening tools.
   Select the primary connection in PPTB. If PPTB cannot confirm a switch, close and reopen the tool before continuing.

Local checks cover the macOS ARM64 worker through PPTB's worker manager and the generated page in Edge with a
simulated PPTB host. Full Electron installation, marketplace distribution and hosted sign-in remain unverified.

## Command reference

| Command                     | Purpose                                                                 |
| --------------------------- | ----------------------------------------------------------------------- |
| `paqvilo prism dev`         | Start Prism and its Refract daemon (`--port`, `--open`, `--mirage-dir`) |
| `paqvilo prism status`      | The instance started from this state folder                             |
| `paqvilo prism stop`        | Stop it                                                                 |
| `paqvilo prism doctor`      | Check the Refract build: runtime, staged host, renderer                 |
| `paqvilo prism connections` | Stored connections and their credential sources                         |
| `paqvilo prism pptb`        | Write a PPTB tool package for one featured tool (`--tool`, `--out`)     |

Every command accepts `--json`. Failures print `{ ok: false, error: { code, message } }` and exit 1; codes include
`refract_not_configured`, `refract_not_built`, `refract_incompatible`, `refract_host_missing`, `refract_host_incompatible`,
`refract_runtime_missing`, `refract_start_failed`,
`prism_running`, `unknown_command`, `unsupported_option` and `invalid_argument`.
