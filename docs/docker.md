# Run Paqvilo in Docker

One image holds Node, Git, the toolkit and a headless Chromium. You mount your project folder (catalogue, packs, tests)
and your portal and Solution exports; Mirage runs in the container and your own browser opens it through published
`127.0.0.1` ports. Nothing else needs installing on the host.

## Get the image

Releases publish `ghcr.io/maksii/paqvilo` for `linux/amd64` and `linux/arm64`. Use the version your `package.json` pins:

| Tag                         | Contents                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| `0.9.9`, `0.9`, `latest`    | Toolkit, Node 26, npm, Git and Playwright's Chromium (`PAQVILO_BROWSER=chromium`)           |
| `0.9.9-slim`, `slim`        | The same without a browser: Mirage, `analyze`, `doctor` and tests that open no browser      |
| `0.9.9-msedge`, `msedge`    | Also Microsoft Edge, for tests that launch the `msedge` channel themselves (amd64 only)     |
| `next`, `preview-…`         | Prereleases and branch previews, as on npm                                                  |
| `branch-<name>`, `sha-<12>` | Built on demand from a branch ([CONTRIBUTING](../CONTRIBUTING.md#docker-image)), not stable |

Each image carries an SBOM, build provenance and a GitHub attestation:
`gh attestation verify oci://ghcr.io/maksii/paqvilo:0.9.9 --repo maksii/paqvilo`.

To build one from a checkout instead: `docker build -t paqvilo .`, with `--build-arg VARIANT=slim` or
`--build-arg VARIANT=msedge --platform linux/amd64` for the other variants.

## Try the demo

```sh
docker run --rm -it --sysctl net.ipv4.ip_local_port_range="8800 8899" \
  -p 127.0.0.1:8787:8787 -p 127.0.0.1:8800-8899:8800-8899 ghcr.io/maksii/paqvilo
```

Open <http://127.0.0.1:8787/>. The container copies the [demo](demo.md) to `/workspace/demo/paqvilo-example` and
serves it; mount a host folder at `/workspace/demo` to edit it and keep it between runs.

## Run your project

Copy [docker/compose.example.yml](https://github.com/maksii/paqvilo/blob/main/docker/compose.example.yml) next to
your `paqvilo.config.yml` as `compose.yaml`, then run `docker compose up`. Adjust three things in it:

1. **The command.** `mirage start --config paqvilo.config.yml --portals all` runs every catalogue site until the
   container stops. `mirage serve --config paqvilo.config.yml --site <id>` runs one site, `mirage serve --project
mirage.project.yml` a standalone organization. Arguments are the same as on the host ([CLI](cli.md)).
2. **The mounts.** The project goes to `/workspace/project`, the working directory. A
   [scaffolded project](project-scaffold.md) keeps its exports under `./sources`, so that mount is enough. Exports in
   other checkouts get read-only mounts, and `PAQVILO_REPO` names the portal checkout inside the container (shell
   variables override the project's `.env`). Mount the checkouts' common parent folder to keep Solution paths relative
   to the portal checkout working.
3. **The ports.** Publish each fixed port of the configuration (every site's `mirage.port`, any `dataverse.port`) as
   `127.0.0.1:P:P`, plus the whole ephemeral range.

Any other command runs with the same mounts, such as `docker compose run --rm mirage npm test`. Without compose:

```sh
docker run --rm -v "$PWD:/workspace/project" --tmpfs /workspace/project/node_modules:mode=1777 \
  ghcr.io/maksii/paqvilo mirage preflight --config paqvilo.config.yml
```

`docker run … help` lists the container's commands.

## Ports and addresses

Mirage binds only `127.0.0.1` and answers only a `127.0.0.1:<port>` Host header. The entrypoint keeps that rule and
relays each loopback listener to the container's own address on the same port, so `127.0.0.1:P:P` reaches it unchanged
and every address Mirage prints works on the host.

- **Use `127.0.0.1`**, not `localhost`: other Host headers get 403, in Docker as on the host.
- **The ephemeral range.** The administration (`/_sim/`), apps and sign-in listeners and persona instances take free
  ports. `--sysctl net.ipv4.ip_local_port_range="8800 8899"` keeps them in a range you publish whole; keep it apart
  from your fixed ports and from host programs. Four portals in one container used 16 ports.
- **Publish on `127.0.0.1` only.** Containers on the same Docker network can reach relayed ports, a development
  browser's debugging port included, and every local account and container that reaches Mirage's ports can administer
  it. `PAQVILO_CONTAINER_RELAY_PORTS` limits the relay to the ports you list.
- **Host network.** With `--network host` the runtimes listen on the host's own `127.0.0.1`: open them there. A Linux
  host needs no setup; Docker Desktop needs **Settings > Resources > Network > Enable host networking**, which is off at
  first. Nothing is relayed, so Mirage stays unreachable from other machines, and no port needs publishing.
- **Two containers** need different fixed ports and different ranges ([several instances](#several-instances)).

## Operate the container

- **Health.** The image's healthcheck marks a serving container healthy once every published listener answers, and a
  container running another command (such as `npm test`) healthy at once. `docker compose ps` shows it; use it with
  `depends_on: condition: service_healthy` to start tests after Mirage.
- **Logs.** Runtimes log to the container output: `docker compose logs -f mirage`. The compose file rotates them
  (3 × 10 MB). `PAQVILO_CONTAINER_RELAY_LOG=0` silences the relay's own lines.
- **Connect.** `docker compose exec mirage sh` opens a shell in the project; `docker compose exec mirage paqvilo mirage
status --config paqvilo.config.yml` runs a command beside the runtimes.
- **Stop and restart.** `Ctrl+C`, `docker compose stop` or `docker compose down` stops the runtimes through
  `mirage stop`, which saves their state (`stop_grace_period: 30s`; with `docker stop` use `-t 30`). Docker Desktop on
  Windows needs about a quarter of a second per published port to stop a container: a smaller range stops faster.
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
docker build -t paqvilo-refract ../paqvilo-refract
docker build -t paqvilo-prism -f docker/prism.Dockerfile docker
docker run --rm -it --sysctl net.ipv4.ip_local_port_range="8800 8899" -p 127.0.0.1:8800-8899:8800-8899   -v "$PWD:/workspace/project" --tmpfs /workspace/project/node_modules:mode=1777   paqvilo-prism prism dev --port 8890
```

Open the address Prism prints. To use it with a Mirage in the same container, start the container with `mirage serve …`
and run `docker exec -it <container> paqvilo prism dev --port 8890`. The relay never publishes Refract's own port: Refract
answers any caller that reaches it, and Prism is the only one that should.

## Several instances

Run one container per branch, test run or colleague, and tell them apart by asking each one
([runtime identity](../mirage/docs/runtime-identity.md)):

```sh
paqvilo mirage whoami --url http://127.0.0.1:9787
```

```text
http://127.0.0.1:9787 is Mirage 0.9.9 · "feature/login" · power-pages site portal · sources portal feature/login @ 3b730e3 · in docker (paqvilo:browser 3b730e3) · instance f3ca61ad
```

- **Name each one.** `PAQVILO_MIRAGE_NAME` (the compose file passes it from the shell or `.env`) appears in the
  identity, `mirage status` and the `served by` line of `lense dev`. The answer also carries the toolkit version, the
  image variant and commit, the site and the sources' Git branch and commit.
- **Separate them.** Each copy of the compose file in its own folder is its own compose project. Give each its own
  fixed ports (`mirage serve --port 9787`, or the site's `mirage.port`), its own range
  (`PAQVILO_CONTAINER_PORT_FIRST`/`LAST`) and, for a demo, `demo --port 9787`.
- **Point Lense at one.** Add the instance as an environment, such as `PAQVILO_PORTAL_ENV_LOGIN=http://127.0.0.1:9787`,
  and run `lense dev --env login`. Lense names the Mirage it reached; your sources are laid over what that instance
  serves, as over a deployed portal.
- **Another machine or a VM.** Forward the instance's fixed ports and its range to the same port numbers on your
  `127.0.0.1`, for example `ssh -L 9787:127.0.0.1:9787 -L 8850:127.0.0.1:8850 … user@vm`, then use the forwarded
  addresses. Mirage refuses any other address, so a forward to other port numbers, a reverse proxy or a public address
  gets 403; keep the range small (`PAQVILO_CONTAINER_PORT_FIRST`/`LAST`) to forward it whole.

## Settings

| Variable                                                      | Read by      | Effect                                                           |
| ------------------------------------------------------------- | ------------ | ---------------------------------------------------------------- |
| `PAQVILO_CONTAINER_IMAGE`                                     | compose file | The image, such as `ghcr.io/maksii/paqvilo:0.9.9-slim`           |
| `PAQVILO_CONTAINER_PORT_FIRST`, `PAQVILO_CONTAINER_PORT_LAST` | compose file | The ephemeral range (8800–8899)                                  |
| `PAQVILO_CONTAINER_RELAY_PORTS`                               | container    | Relay only these ports and ranges, such as `8787-8790,8800-8899` |
| `PAQVILO_CONTAINER_RELAY_LOG`                                 | container    | `0` silences relay messages                                      |
| `PAQVILO_MIRAGE_NAME`                                         | Mirage       | The instance name its identity and `mirage status` report        |
| `PAQVILO_REPO`, `PAQVILO_BROWSER`, other `PAQVILO_*`          | toolkit      | As on the host ([configuration](configuration.md))               |

Compose reads them from the shell or the project's `.env`; the toolkit accepts the container ones there too.

## Files, users and dependencies

- **node_modules.** Mount an empty folder over the project's `node_modules`, as the compose file's `tmpfs` does. The
  entrypoint links the container's toolkit at `node_modules/paqvilo` and `node_modules/.bin/paqvilo`, so data packs,
  tests and scripts use it. A host `node_modules` is never written; one that holds another Paqvilo version is reported.
  On Linux, Docker creates a missing `node_modules` mount point in the project as root: run `npm install` on the host
  first if you also work outside the container, or remove the empty folder.
- **Toolkit version.** The image runs its own toolkit version, whatever `package.json` pins: pick the matching tag.
  Packs and tests can import the toolkit's dependencies (`yaml`, `playwright-core` and others); for more, build an
  image `FROM ghcr.io/maksii/paqvilo` that installs them, or that adds the .NET 10 SDK and ICU (`libicu`) to run original
  plug-in assemblies ([plug-ins](../mirage/docs/dataverse-plugins.md); without them, mocks and JavaScript models run).
- **Watching and state.** Source edits on a bind mount reload the runtime as on the host, within about three seconds on
  Docker Desktop. Windows folders report no edits to a container, so their files are checked once a second. State goes
  to `.paqvilo/` in the project; mount exports with `:ro`.
- **Linux file owners.** On a Linux host whose uid is not 1000, run as yourself so project files stay yours: set the
  compose file's `user:` to your `id -u`:`id -g`, or pass `--user "$(id -u):$(id -g)"`. The image gives any user a
  writable home, in `docker exec` too, and Git accepts the mounted checkouts.
- **Memory.** Four portals with sizeable presets used about 5 GiB; raise Docker Desktop's limit if the container is
  stopped for lack of it.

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
