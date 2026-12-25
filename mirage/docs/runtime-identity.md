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
facts are not part of the identity document, which holds no path. A [moved server time](time.md) has a line of its own.

## What it never holds

The answer goes to any client that reaches the listener, so it holds no token (neither the administration's, the
pages' nor the apps'), no secret, no environment variable other than the instance name, no absolute path and no Git
remote. It is answered before any route, outside tracing and the audit, and it keeps every listener's rules:

- **Host.** A request whose `Host` is not the listener's own `127.0.0.1:<port>` gets 403, as every other request does.
  The names of `dataverse.publicOrigins` and [`publicOrigins`](#public-names-of-a-site) never open this document.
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

There are two exceptions, both for a TLS gateway of your own that forwards the original `Host` header. The Dataverse API
also answers under the exact names that you list in `dataverse.publicOrigins` and `dataverse.publicAuthority`
([public names](dataverse-api.md#public-names-through-your-gateway)). The pages of a site also answer under its
`publicOrigins`:

## Public names of a site

Another container, or a browser there, can open the pages of a site under a name that you list:

```yaml
publicOrigins:
  - https://portal.example.com
```

Write it at the site in the catalogue, at a portal of the project or at the top of a project with one portal. Then let your
gateway send the name to the portal's port with the original `Host` header, as in the
[sample for the Dataverse API](dataverse-api.md#public-names-through-your-gateway). Mirage still listens on loopback only.

- **Entries** are exact origins with the rules of `dataverse.publicOrigins`: `https`, lower case, no path, wildcard or default
  port. `http` is accepted for a loopback name only, so `http://mirage:8787` is refused: the browser would send the
  session without encryption. Use the gateway.
- **Host** must be a listed name with its port, as a whole. `X-Forwarded-*` headers have no effect, and every other name
  gets 403 as before.
- **Keep the `Host` header.** A gateway that replaces it, as nginx does by default (`proxy_set_header Host $http_host;` keeps
  it), turns every public request into a loopback one. Mirage cannot tell them apart, and loopback opens the
  administration links, the persona catalogue and the token of the tools. Check it: `/_sim/` must answer 403 under the
  public name.
- **Pages** and their Web API, forms, files, flows and server logic answer. Links, sign-in redirects and `request.url` name
  the origin that the request used, also when loopback clients use the site at the same time.
- **Cookies** get `Secure` under an `https` name. They have no `Domain`, so another name never gets them.
- **Writes** need a page of the same name. A page of another listed name, of the administration or of loopback is another
  site. The anti-forgery token belongs to one browser, also for a client that is no browser and with
  `identityProvider.pairedBrowserTokens: false`. The token of the administration (`x-sim-csrf`) does not count.
- **Source maps** stay on loopback, because they name files of your computer and hold their text.
- **Sign-in.** `/SignIn` shows the local contacts and accepts their sign-in. The persona catalogue needs the loopback
  address, because a persona can start a runtime of its own. An external provider of the site also works, and the browser
  returns to the name where it began. The page of the local identity provider itself has a loopback address only, so this
  needs a browser on the machine of the runtime. A browser on another machine or in another container signs in with a
  contact.
- **Endpoints of data packs** answer for the visitor of the page. On such a path only the pack answers, never the
  administration.
- **Never answered:** all other paths of `/_sim/`, `/_setup/`, the apps (`/_apps/`, `/main.aspx`, `/api/data/`), session links and
  `/.well-known/paqvilo`, whatever the method, the spelling or the headers are (403 `PublicNameRefused`). A site that is
  connected to a real portal (live mode or a live route) answers nothing under a public name.
- `mirage status` prints the names, and `mirage preflight` lists them as `PORTAL_PUBLIC_ORIGINS`.

**Anyone who reaches the gateway can sign in as any contact of the site.** Use invented data and a private network. The setting
does not protect the administration from a container that reaches the relayed ports, because a client can send any `Host`
header. Limit those ports with [`PAQVILO_CONTAINER_RELAY_PORTS`](../../docs/docker.md#ports-and-addresses).
