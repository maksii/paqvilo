# Prism

Prism runs original XrmToolBox tools on macOS and Linux, against Mirage organizations and online Dataverse
environments, through [Paqvilo Refract](https://github.com/maksii/paqvilo-refract). Refract loads the published tool
package unchanged in a .NET 11 worker; Prism manages connections, asks for consent and renders the tool's live controls
in its workbench. The same tool views can be packaged as Power Platform ToolBox (PPTB) tools.

Prism is a preview. The ten featured tools are the releases Refract qualified on Apple Silicon macOS against local
fixtures; hosted Dataverse, Linux, Windows and the rest of the catalogue are not qualified. Each tool card links to its
evidence and lists what is still open.

The design and its decisions are in [Prism design](design/prism.md).

## Requirements

- A Refract build: a [paqvilo-refract](https://github.com/maksii/paqvilo-refract) checkout where you ran its
  [publish and stage steps](https://github.com/maksii/paqvilo-refract#run-on-macos), or a Refract publish folder.
- The staged XrmToolBox host Refract reports in `doctor` (`originalHostAvailable`).

```sh
paqvilo prism doctor --refract ../paqvilo-refract
```

Set `PAQVILO_REFRACT` instead of passing `--refract` each time. `--refract-host` or `PAQVILO_REFRACT_HOST` selects
another staged host folder.

## Start

Run the workbench on the host when using the Paqvilo Docker image for Mirage. Refract relies on its loopback
listener staying private, and the image relays loopback listeners to the container network.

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
daemon the crashed instance left behind. If Prism stops while the page is open, the page says so and reloads when Prism
is back. Keep `.paqvilo/` out of Git.

| Page        | What it does                                                                                                |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| Home        | The default connection and its status, runtimes waiting to be connected, your installed tools               |
| Tools       | Installed tools, the ten most downloaded at the versions tested with Refract, the full XrmToolBox catalogue |
| Connections | Mirage runtimes found on this computer and your connections, each with the status Prism last observed       |
| Workbench   | One tab per open tool, each with its own connection                                                         |
| Settings    | Versions, state folder, theme, the folders Prism watches for Mirage, diagnostics to copy                    |

## Connections

A connection is a Mirage organization or an online Dataverse environment, with an environment type (Local,
Development, Test, UAT, Production) shown as a colour everywhere the connection appears. Production is red, and a tool
that changes data asks before it opens on it or is switched to it.

**New connection** offers five ways in:

| Way in                                | What happens                                                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local Mirage organization             | Choose a running runtime. Prism registers its own app in the simulator and signs in for you.                                                                        |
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
**Force close**. If a tool cannot start, the bar says why and offers **Try again**. Tools keep running in Refract when
the page reloads and come back as tabs.

## PPTB packages

```sh
paqvilo prism pptb --tool fetchxml-builder --out ./pptb-fetchxml-builder --refract ../paqvilo-refract
```

`pptb` writes a PPTB tool folder: `package.json`, `pptb.config.json` declaring the Refract worker, and `dist/` with the
same tool view Prism uses, its PPTB host adapter and Refract's renderer. The view talks to Refract through
`toolboxAPI.workers`, takes the active PPTB connection and uses PPTB notifications, files, settings and theme.

Not yet usable in PPTB Desktop as is:

- PPTB 1.2.8 accepts .NET workers for net8.0 to net10.0, and Refract targets .NET 11. The package declares a
  `Paqvilo.Refract` .NET tool that Refract does not publish yet.
- PPTB does not give tools its sign-in, so Refract needs its own signed-in profile for the PPTB connection's
  organization. The page says so when none matches.
- The package has been checked with a stand-in for PPTB's worker manager against Refract's real worker, not inside PPTB
  Desktop.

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
`refract_not_configured`, `refract_not_built`, `refract_start_failed`, `prism_running`, `prism_container_not_supported`,
`unknown_command`, `unsupported_option` and `invalid_argument`.
