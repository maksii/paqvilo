# Runtime identity

Every Mirage runtime says which Mirage it is at `GET /.well-known/paqvilo`, on each of its own listeners: the portal,
the administration and the apps of a Power Pages runtime, and both listeners of a
[standalone organization](standalone-organization.md). The Dataverse API listener does not answer it. Use it when
several runtimes run at once, such as one container per branch for a regression run, a runtime on a shared VM, or one on
a colleague's machine: the answer names the toolkit version, the instance, what it runs and where.

```sh
curl http://127.0.0.1:8787/.well-known/paqvilo
paqvilo mirage whoami --url http://127.0.0.1:8787
```

`paqvilo mirage whoami` prints it ([CLI](../../docs/cli.md)); without `--url` it asks the catalogue site's Mirage port,
or the address of `--env`. It exits 0 when a Mirage answered and 1 otherwise, so a script can wait for the right
instance. `lense dev` asks each loopback target as it opens it, prints a `served by` line and adds `mirage` to the agent
session status ([Lense](../../docs/lense.md)).

## The document

| Field                                                          | Holds                                                                                                                                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `schemaVersion`, `service`                                     | `1` and `mirage`. A client reads only the versions it knows; later versions only add fields                                                                                                |
| `toolkit.version`                                              | The Paqvilo version that serves the address                                                                                                                                                |
| `instance.id`                                                  | A random identifier of this run: a restarted runtime has a new one                                                                                                                         |
| `instance.name`                                                | `PAQVILO_MIRAGE_NAME` when it is set, such as the branch or test run the instance serves; else `null`                                                                                      |
| `instance.startedAt`, `uptimeSeconds`                          | When the runtime started                                                                                                                                                                   |
| `instance.hostname`, `pid`                                     | The machine or container, and the runtime process                                                                                                                                          |
| `instance.container`                                           | `null` on a host; in a container its `engine` (`docker`, `podman`, `kubernetes`) and, in the Paqvilo image, `image` with its `variant` and the `revision` it was built from                |
| `runtime.kind`, `site`                                         | `power-pages`, `model-driven` or `dataverse-api`, and the catalogue site or project portal                                                                                                 |
| `runtime.listener`                                             | Which listener answered: `portal`, `administration` or `apps`                                                                                                                              |
| `runtime.origins`                                              | Every address of the runtime as it sees them: portal, administration, apps, identity provider, Dataverse API                                                                               |
| `runtime.website`, `pages`, `simulation`, `preset`, `features` | The site's name and page count, the simulation level, the startup preset, and which surfaces it serves                                                                                     |
| `sources`, `project`                                           | The folder names of the portal export (standalone: the first Solution root) and of the project, the configuration file name, and each one's Git `branch` and `commit` (`null` outside Git) |

The Git branch and commit are read when asked, at most every ten seconds, so a checkout that moves while the runtime
runs is reported as it is now. `instance` is also in `GET /_sim/api/status`, and `mirage status` prints its name and
container.

## What it runs

After the identity, `paqvilo mirage whoami` asks the runtime's [status route](sim-administration.md#status-payload) what
it runs: the startup profile, default persona, plug-in mode, companion services, state file, uptime, version and whether
the configuration changed since the start ([what status shows](toolkit-integration.md#what-status-shows)). `--json` has
it under `running`, `null` when no listener of the asked address serves the status route, as for an older version. These
facts are not part of the identity document, which holds no path.

## What it never holds

The answer goes to any client that reaches the listener, so it holds no token (neither the administration's, the
pages' nor the apps'), no secret, no environment variable other than the instance name, no absolute path and no Git
remote. It is answered before any route, outside tracing and the audit, and it keeps every listener's rules:

- **Host.** A request whose `Host` is not the listener's own `127.0.0.1:<port>` gets 403, as every other request does.
- **Other sites.** It carries no CORS headers and `Cross-Origin-Resource-Policy: same-origin`, so another site's page
  can neither read nor embed it.
- **Methods.** `GET` and `HEAD` only; anything else gets 405.

`PAQVILO_MIRAGE_NAME` must be 1 to 80 letters, digits, spaces or `. _ : / @ + # -`, starting with a letter or digit;
another value refuses the start.

## Reach a runtime on another machine

Mirage listens only on loopback, also in Docker ([Docker](../../docs/docker.md#ports-and-addresses)): on `127.0.0.1`,
unless an embedding caller passes `localhost` or `::1` as `host`. To use one on a VM, a server or a colleague's machine,
forward its ports to the same port numbers on your `127.0.0.1`, for example with SSH, then ask and open the forwarded
addresses as if the runtime were local. The portal, administration and apps listeners refuse with 403 a forward that
changes the address or port, a reverse proxy or a public address: the runtime's sign-in, redirects and tokens carry its
own origin. `mirage whoami` refuses to ask an address that is not on loopback.
