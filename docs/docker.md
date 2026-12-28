# Run Paqvilo in Docker

One image holds Node, Git, the toolkit and a headless Chromium. You mount your project folder (catalogue, packs, tests)
and your portal and Solution exports; Mirage runs in the container and your own browser opens it through published
`127.0.0.1` ports. Nothing else needs installing on the host.

## Get the image

Releases publish `ghcr.io/maksii/paqvilo` for `linux/amd64` and `linux/arm64`. Use the version your `package.json` pins:

| Tag                         | Contents                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| `1.0.0`, `1.0`, `latest`    | Toolkit, Node 26, npm, Git and Playwright's Chromium (`PAQVILO_BROWSER=chromium`)           |
| `1.0.0-slim`, `slim`        | The same without a browser: Mirage, `analyze`, `doctor` and tests that open no browser      |
| `1.0.0-msedge`, `msedge`    | Also Microsoft Edge, for tests that launch the `msedge` channel themselves (amd64 only)     |
| `next`, `preview-…`         | Prereleases and branch previews, as on npm                                                  |
| `branch-<name>`, `sha-<12>` | Built on demand from a branch ([CONTRIBUTING](../CONTRIBUTING.md#docker-image)), not stable |

Each image carries an SBOM, build provenance and a GitHub attestation:
`gh attestation verify oci://ghcr.io/maksii/paqvilo:1.0.0 --repo maksii/paqvilo`.

Build and smoke-test the default image from a toolkit checkout with these commands.

```sh
docker build -t paqvilo .
node scripts/docker-smoke.mjs --image paqvilo --variant browser
```

For the other variants, add `--build-arg VARIANT=slim` or `--build-arg VARIANT=msedge --platform linux/amd64`
to the build and set `--variant` to `slim` or `msedge` in the smoke test.

## Try the demo

```sh
docker run --rm -it --sysctl net.ipv4.ip_local_port_range="8800 8899" -p 127.0.0.1:8787:8787 -p 127.0.0.1:8800-8899:8800-8899 ghcr.io/maksii/paqvilo
```

Open <http://127.0.0.1:8787/>. The container copies the [demo](demo.md) to `/workspace/demo/paqvilo-example` and
serves it; mount a host folder at `/workspace/demo` to edit it and keep it between runs.

## Run your project

Copy [docker/compose.example.yml](https://github.com/maksii/paqvilo/blob/main/docker/compose.example.yml) next to
your `paqvilo.config.yml` as `compose.yaml`, then run `docker compose up`. Adjust three things in it:

1. **The command.** `mirage start --config paqvilo.config.yml --portals all` runs every catalogue site until the
   container stops. `mirage serve --config paqvilo.config.yml --site <id>` runs one site. Use
   `mirage serve --project mirage.project.yml` for a standalone organization. The [CLI](cli.md) accepts the same
   arguments as on the host.
2. **The mounts.** The project goes to `/workspace/project`, the working directory. A
   [scaffolded project](project-scaffold.md) keeps its exports under `./sources`, so that mount is enough. Exports in
   other checkouts get read-only mounts, and `PAQVILO_REPO` names the portal checkout inside the container (shell
   variables override the project's `.env`). Mount the checkouts' common parent folder to keep Solution paths relative
   to the portal checkout working.
3. **The ports.** Publish each fixed port of the configuration (every site's `mirage.port`, any `dataverse.port`) as
   `127.0.0.1:P:P`, plus the whole ephemeral range.

Any other command runs with the same mounts, such as `docker compose run --rm mirage npm test`. Without compose, run
this in the project folder. It needs Docker Engine 23 or later. In Git Bash on Windows, write `MSYS_NO_PATHCONV=1` before
it, or the shell changes the container path:

```sh
docker run --rm -v .:/workspace/project --tmpfs /workspace/project/node_modules:mode=1777 ghcr.io/maksii/paqvilo mirage preflight --config paqvilo.config.yml
```

`docker run … help` lists the container's commands.

## Ports and addresses

Mirage binds only `127.0.0.1` and answers only a `127.0.0.1:<port>` Host header. The entrypoint keeps that rule and
relays each loopback listener to the container's own address on the same port, so `127.0.0.1:P:P` reaches it unchanged
and every address Mirage prints works on the host.

- **Use `127.0.0.1`**, not `localhost`: other Host headers get 403, in Docker as on the host. Only the Dataverse API can
  take [public names](#a-gateway-with-public-names) that you list.
- **The ephemeral range.** The administration (`/_sim/`), apps and sign-in listeners and persona instances take free
  ports. `--sysctl net.ipv4.ip_local_port_range="8800 8899"` keeps them in a range you publish whole; keep it apart
  from your fixed ports and from host programs.
- **Publish on `127.0.0.1` only.** Containers on the same Docker network can reach relayed ports, a development
  browser's debugging port included, and every local account and container that reaches Mirage's ports can administer
  it. `PAQVILO_CONTAINER_RELAY_PORTS` limits the relay to the ports you list.
- **Host network.** With `--network host` the runtimes listen on the host's own `127.0.0.1`: open them there. A Linux
  host needs no setup; Docker Desktop needs **Settings > Resources > Network > Enable host networking**, which is off at
  first. Nothing is relayed, so Mirage stays unreachable from other machines, and no port needs publishing.
- **Pages for another container.** List the public name of the site in
  [`publicOrigins`](../mirage/docs/runtime-identity.md#public-names-of-a-site) and send it to the portal's port through a
  [gateway](#a-gateway-with-public-names). Set `PAQVILO_CONTAINER_RELAY_PORTS` to the ports of the gateway's names, so that
  no other container reaches the administration.
- **Web hooks to another container.** A registered web hook calls loopback only. List the origin of the service in
  [`webhookOrigins`](../mirage/docs/dataverse-plugins.md#webhookorigins), for example `http://backend:8080`.
- **Two containers** need different fixed ports and different ranges ([several instances](#several-instances)).

### A gateway with public names

An application that needs `https` addresses, such as `https://org.crm.example.com` and
`https://login.microsoftonline.com`, reaches the Dataverse API through a TLS gateway in the same Compose project. List
the names in the configuration, as on the host
([public names](../mirage/docs/dataverse-api.md#public-names-through-your-gateway)):

```yaml
dataverse:
  port: 9001
  publicOrigins: [https://org.crm.example.com]
  publicAuthority: https://login.microsoftonline.com
```

Add the gateway and your application to the compose file (`configs.content` needs Docker Compose 2.23.1 or later). The aliases lead the names to the gateway inside this network
only:

```yaml
services:
  gateway:
    image: caddy:2
    configs:
      - { source: caddyfile, target: /etc/caddy/Caddyfile }
    volumes: [gateway-data:/data]
    networks:
      default:
        aliases: [org.crm.example.com, login.microsoftonline.com]
configs:
  caddyfile:
    content: |
      {
        local_certs
      }
      org.crm.example.com, login.microsoftonline.com {
        reverse_proxy mirage:9001
      }
volumes:
  gateway-data:
```

The gateway keeps the `Host` header and rewrites nothing. Let the application trust its certificate authority,
`/data/caddy/pki/authorities/local/root.crt`, for example with `NODE_EXTRA_CA_CERTS`. If you set
`PAQVILO_CONTAINER_RELAY_PORTS`, include the Dataverse port. Do not publish the gateway's ports: anyone who reaches it can
sign in as any user of the simulator. For several organizations, give each name the port of its organization and
`login.microsoftonline.com` the port of the authority
([several organizations](../mirage/docs/toolkit-integration.md#several-organizations-behind-one-authority)).

## Operate the container

- **Health.** A serving container is healthy when all selected loopback ports accept connections and each runtime
  answers HTTP on at least one port. Other commands such as `npm test` pass the healthcheck immediately.
  Use `docker compose ps` to check status. Set the dependent service's `depends_on.mirage.condition`
  to `service_healthy` to start tests after Mirage.
- **Logs.** Runtimes log to the container output: `docker compose logs -f mirage`. The compose file rotates them
  (3 × 10 MB). `PAQVILO_CONTAINER_RELAY_LOG=0` silences the relay's own lines.
- **Connect.** `docker compose exec mirage sh` opens a shell in the project. To list running sites, use
  `docker compose exec mirage paqvilo mirage status --config paqvilo.config.yml`.
- **Stop and restart.** `Ctrl+C`, `docker compose stop` or `docker compose down` stops the runtimes through
  `mirage stop`, which saves their state. The compose file allows 30 seconds for shutdown. Use `docker stop -t 30`
  for the same grace period outside Compose. If stopping is slow on Docker Desktop, narrow the published range
  while leaving room for all listeners.
- **After a crash.** The compose file restarts a crashed container up to three times (`restart: on-failure:3`). A new
  container also takes over the project of one that was killed or removed: each container holds a lock in
  `.paqvilo/containers/` while it runs, so a project that a running container uses is still refused.
- **Hardening.** The image runs as the unprivileged user `node` under `tini`, and the toolkit's files are read-only to
  it. The compose file also drops every Linux capability and sets `no-new-privileges`; Mirage and Chromium need
  neither.

## Prism

[Prism](prism.md) needs .NET and a [Refract](https://github.com/maksii/paqvilo-refract) build, which the published image
does not contain. Build an image that does from the two checkouts:

```sh
docker build --build-arg VARIANT=slim -t paqvilo:prism-base .
docker build -t paqvilo-refract ../paqvilo-refract
docker build -t paqvilo-prism -f docker/prism.Dockerfile docker
docker run --rm -it --sysctl net.ipv4.ip_local_port_range="8800 8899" \
  -p 127.0.0.1:8800-8899:8800-8899 -v "$PWD:/workspace/project" \
  --tmpfs /workspace/project/node_modules:mode=1777 paqvilo-prism prism dev --port 8890
```

Open the address Prism prints. If Prism is the main command, use Ctrl+C or `docker stop -t 30 <container>` so it can
close Refract before the container exits. Docker ends all `docker exec` commands when the main command exits.

To use Prism with a Mirage in the same container, start the container with `mirage serve …` and run
`docker exec -it <container> paqvilo prism dev --port 8890`. Close Prism with
`docker exec <container> paqvilo prism stop` before stopping Mirage. The relay keeps Refract's unauthenticated API
inside the container.

## Several instances

Run one container per branch, test run or colleague, and tell them apart by asking each one
([runtime identity](../mirage/docs/runtime-identity.md)):

```sh
paqvilo mirage whoami --url http://127.0.0.1:9787
```

- **Name each one.** `PAQVILO_MIRAGE_NAME` (the compose file passes it from the shell or `.env`) appears in the
  identity, `mirage status` and the `served by` line of `lense dev`. The answer also carries the toolkit version, the
  image variant and commit, the site and the sources' Git branch and commit.
- **Separate them.** Each copy of the compose file in its own folder is its own compose project. Give each its own
  fixed ports (`mirage serve --port 9787`, or the site's `mirage.port`), its own range
  (`PAQVILO_CONTAINER_PORT_FIRST`/`LAST`) and, for a demo, `demo --port 9787`.
- **Point Lense at one.** Add the instance as an environment, such as `PAQVILO_PORTAL_ENV_LOGIN=http://127.0.0.1:9787`,
  and run `paqvilo lense dev --env login`. Lense names the Mirage it reached; your sources are laid over what that instance
  serves, as over a deployed portal.
- **Another machine or a VM.** Forward the instance's fixed ports and its range to the same port numbers on your
  `127.0.0.1`, for example `ssh -L 9787:127.0.0.1:9787 -L 8850:127.0.0.1:8850 … user@vm`, then use the forwarded
  addresses. Mirage refuses any other address, so a forward to other port numbers, a reverse proxy or a public address
  gets 403, except the names you list for the Dataverse API ([a gateway](#a-gateway-with-public-names)). Keep the range
  small (`PAQVILO_CONTAINER_PORT_FIRST`/`LAST`) to forward it whole.

## Settings

| Variable                                                      | Read by      | Effect                                                           |
| ------------------------------------------------------------- | ------------ | ---------------------------------------------------------------- |
| `PAQVILO_CONTAINER_IMAGE`                                     | compose file | The image, such as `ghcr.io/maksii/paqvilo:1.0.0-slim`           |
| `PAQVILO_CONTAINER_PORT_FIRST`, `PAQVILO_CONTAINER_PORT_LAST` | compose file | The ephemeral range (8800–8899)                                  |
| `PAQVILO_CONTAINER_RELAY_PORTS`                               | container    | Relay only these ports and ranges, such as `8787-8790,8800-8899` |
| `PAQVILO_CONTAINER_RELAY_LOG`                                 | container    | `0` silences relay messages                                      |
| `PAQVILO_MIRAGE_NAME`                                         | Mirage       | The instance name its identity and `mirage status` report        |
| `PAQVILO_REPO`, `PAQVILO_BROWSER`, other `PAQVILO_*`          | toolkit      | As on the host ([configuration](configuration.md))               |

Compose reads the image, port range and instance name from the shell or the project's `.env`. Pass relay settings
explicitly under `services.mirage.environment` so they reach the container entrypoint. For example, add
`PAQVILO_CONTAINER_RELAY_LOG: '0'` to silence relay messages.

## Files, users and dependencies

- **node_modules.** Mount an empty folder over the project's `node_modules`, as the compose file's `tmpfs` does. The
  entrypoint links the container's toolkit at `node_modules/paqvilo` and `node_modules/.bin/paqvilo`, so data packs,
  tests and scripts use it. A host `node_modules` is never written; one that holds another Paqvilo version is reported.
  On Linux, Docker creates a missing `node_modules` mount point in the project as root: run `npm install` on the host
  first if you also work outside the container, or remove the empty folder.
- **Toolkit version.** The image runs its own toolkit version, whatever `package.json` pins: pick the matching tag.
  Packs and tests can import the toolkit's dependencies (`yaml`, `playwright-core` and others); for more, build an
  image `FROM ghcr.io/maksii/paqvilo` that installs them, or that adds the .NET 10 SDK and ICU (`libicu`) to run
  original plug-in assemblies ([plug-ins](../mirage/docs/dataverse-plugins.md); without them, mocks and JavaScript
  models run).
- **Watching and state.** The runtime watches files on bind mounts. Allow for polling delays on Docker Desktop.
  State goes to `.paqvilo/` in the project. Mount exports with `:ro`.
- **Linux file owners.** On a Linux host whose uid is not 1000, run as yourself so project files stay yours: set the
  compose file's `user:` to your `id -u`:`id -g`, or pass `--user "$(id -u):$(id -g)"`. The image gives any user a
  writable home, in `docker exec` too, and Git accepts the mounted checkouts.
- **Memory.** Use `docker stats` to check memory use as you add sites or personas. If the container runs out of
  memory, reduce the number of sites or raise Docker Desktop's memory limit.

## Limits

- **Lense** `lense dev` needs a visible browser signed in to the live portal, so it runs on the host. Offline Lense
  commands (`list`, `resources`, `audit`, `doctor`, `analyze`) work in the container.
- **Browser windows.** `mirage dev` and `mirage demo` without `--scaffold` open a development browser; in the container
  use `mirage serve` or `mirage start` and your own browser.
- **IPv4.** The relay serves `127.0.0.1` listeners only.

## Licence

The image contains Paqvilo under the [AGPLv3](../LICENSE), with its notices and the JavaScript sources it runs. If you
distribute the image or offer a modified toolkit over a network, the licence's conditions apply as described in the
[README](../README.md#license).
