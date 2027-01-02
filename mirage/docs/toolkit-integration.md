# Mirage in the Lense browser

`paqvilo mirage dev` starts each selected runtime from the catalogue's portal export, dependency-ordered Solution roots,
reference environments and explicit data packs, and opens it in Lense's dedicated browser. Bootstrap reads local
directories only; no reference environment is contacted. `start`, `status` and `stop` manage only the runtimes Paqvilo
started.

```sh
npx --no-install paqvilo mirage dev --config ./paqvilo.config.yml --site portal
```

`paqvilo mirage init` writes the same selection to `.paqvilo/mirage/<site>.project.yml` and prints the `dev` command
that runs it with `--project`; the catalogue form above does not read that file. With `--force` it replaces an existing
file, which stays as it was when the new one does not load.

## The panel

Press **Alt+Shift+P** to open the [Lense panel](../../docs/lense.md). In **Overrides**, press **/** and enter a
path or status to find a failed request under **Page requests**. Each tab remembers its own search while the page
stays open. Press **Esc** to clear the filter.

- **Inspect** shows the current page's template chain, access rules, forms, views, tables, columns, snippets and
  settings. Access rules are reported as the runtime enforces them for the selected persona, so an identity with role
  ids but no contact id is anonymous here too. Permission explanations use this browser's session. Source items open
  their portal or Solution file in the configured editor.
- **Tweaks** signs this browser in or out (from a persona row), selects local enforcement, scenarios and presets.
  By default, the session cookie determines the visitor. See [sign-in and sessions](sim-administration.md#sign-in-and-sessions)
  for the optional identity setting for offline tools.
- **Mirage** shows the runtime's revision, source and content policy. Select **Diagnostics** to open findings in
  [Activity](sim-administration.md#activity) or **Requests for this page** to see the request audit filtered by the
  current path. **Settings & snippets** opens the
  [portal configuration](sim-administration.md#compare-a-local-override-with-the-export).

Mirage watches its sources and reloads local rendering when they change. When a source is missing, a Solution cannot
resolve a relationship, a pack does not match or a managed dependency needs enrichment, read the bootstrap and runtime
diagnostics. Lifecycle files and startup logs stay under `.paqvilo/mirage`; runtime state and discovery files under
`.paqvilo/simulator`. An attached browser is detached on shutdown, not closed.

## Several portals

A catalogue or a version-2 Mirage project can declare several portal sources and shared Solution roots. By default each portal
selects its own Solution subset, reference, deployment profile, `observed` settings and data model, and gets its own
state file.

- `--portals all` starts one runtime per site or shared organization. Each portal uses its own port (`sites.<id>.mirage.port`, or `0` for any
  free port). `--site` chooses the first browser tab; the panel selector switches between local portals and configured
  live references, leaving out `caution` environments unless the catalogue sets `includeCaution: true`. Each portal
  opened in the browser gets its own agent discovery file. When one runtime ends by itself, the terminal names it and
  `mirage dev` goes on with the others; it ends with the last one.
- `--portals selected` starts the selected site and any members of its organization. It is the default unless the catalogue sets `portals: all` or
  `PAQVILO_PORTALS`; a run with `--project` and no `--config` always starts only the project's selected `--portal`.
- `--port`, `--state`, `--preset` and `--solution-root` on the command line apply to the selected site; other sites keep
  their catalogue settings.
- Each runtime has its own session cookie (`paqvilo-mirage-auth-<port>`), so signing in to one portal never signs you in
  to another.

## Shared organizations

Group catalogue sites that need the same live rows. List each site in at most one organization and give the
websites and their exported components distinct record IDs. Set the common Solution roots, data packs, assemblies,
platform limits and Dataverse listener on the organization or in `defaults.mirage`. Keep the portal sources,
ports, deployment profiles and reference environments on their sites.

```yaml
organizations:
  workshop:
    portals: [writers, readers]
    solutionRoots: [./solutions/workshop]
    stateFile: .paqvilo/workshop/state.json
    dataverse: { enabled: true, port: 0 }
sites:
  writers:
    source: ./portals/writers
    mirage: { port: 8787 }
    environments: { dev: https://writers.example.invalid }
  readers:
    source: ./portals/readers
    mirage: { port: 8788 }
    environments: { dev: https://readers.example.invalid }
```

```sh
paqvilo mirage start --config paqvilo.config.yml --site writers --portals all --json
paqvilo mirage status --config paqvilo.config.yml --json
paqvilo mirage stop --config paqvilo.config.yml --site readers
```

Selecting a member starts all its listeners in one process. The selected site leads startup. Its preset and
organization-wide command-line overrides apply once. A site-specific port applies only to its listener. Each portal
serves its own templates, website permissions and sign-in sessions. The portals, model-driven apps at `/_apps/` on
the reported apps origins and the single Organization Web API at `/api/data/v9.2/` use one transactional store,
one event pipeline and one [checkpoint and journal](state-storage.md). Writes are visible on every surface as soon
as they commit, subject to that surface's permissions. Stopping any member stops the organization.

With `--profile billing`, each sibling that declares [the same startup profile](data-packs.md#startup-profiles)
uses its own datasets, companions, persona and start path. Other siblings keep their defaults. The selected site
loads first, then the remaining sites in catalogue order. The selected launch supplies **one base preset** for
the organization. Profiles that specify a base must agree on it. An explicit `--preset` overrides that common base.
Profiles can supply environment variables, operation defaults, `providers` and Dataverse listener settings for the whole
organization. Conflicting requests fail before startup. Explicit Dataverse CLI flags take precedence.

Each site commits its dataset batch together. A failed generator leaves that site's batch unapplied and
preserves earlier sites' successful batches. Fix the generator and restart to resume. Shared slices run once per ID in `provenance.datasetSlices`. Give website-specific
permissions and memberships distinct IDs. In `mirage status --json`, each listener's `runtime.startupPreset.datasets`
lists the requested slices present at startup. Its `appliedDatasets` lists those this listener added on this launch.
[Temporary datasets](data-packs.md#temporary-datasets) that no site of the organization names are taken back.

All companions start after the last listener is ready. Services receive their owning portal and administration
origins, and share the organization's Dataverse and authority origins. Companion names are local to each site.
Use distinct URL prefixes when routing to different services. A conflicting rewrite rejects startup before
launching children. A failed service stops the whole service group. Check `startupPreset.companionServices`
on each service owner and `startupPreset.organizationCompanions` on any member. Starting again through another
member reuses its running listener when the profile, sources and organization settings match. A start compares the platform
facts and settings, `observed` included, of every portal of the group, also without a startup profile. When those of one
portal changed, stop the group and start it again.

The optional `stateFile` resolves relative to the catalogue. By default the checkpoint is under
`.paqvilo/simulator/organizations/<id>/`. Leave unrelated sites ungrouped for independent copies of the data.
A separate `--runtime` process cannot attach to a running group. Use the group's apps and API directly.

For the in-process API, pass `additionalPortals: [{ sourceDir: readerSource, port: 0 }]` to `createSimulator`.
Set common options such as `solutionRoots`, `stateFile`, `dataPacks` and `dataverse` on the parent: an entry refuses an
option that has no effect there. Inspect
`simulator.additionalPortals` for the other listeners and call `close()` on any handle to close the whole group.

## Several organizations behind one authority

An application can switch between environments: the same people, one sign-in, and an organization with its own data in
each environment. List such sites as a tenant. Each site keeps its own data packs, presets, Solutions, state file,
administration and roles; the tenant adds the people, the applications and one authority.

```yaml
portals: all
sites:
  sales:
    mirage:
      port: 8787
      runtime: { kind: dataverse-api }
      dataPacks: [./packs/sales.mjs]
      preset: sales
      dataverse: { port: 9001 }
  service:
    mirage:
      runtime: { kind: dataverse-api }
      dataPacks: [./packs/service.mjs]
      preset: service
      dataverse: { port: 9002 }
tenants:
  contoso:
    sites: [sales, service]
    users:
      - domainname: ada@contoso.example
        fullname: Ada Example
        objectId: 33333333-3333-3333-3333-333333333333
        roles: [System Administrator]
    applications:
      - appId: 22222222-2222-2222-2222-222222222222
        displayName: Switcher
        secretEnvironmentVariable: SIM_SWITCHER_SECRET
        redirectUris: ['http://localhost:3000/callback']
        roles: [System Administrator]
```

```sh
paqvilo mirage start --config paqvilo.config.yml
paqvilo mirage status --config paqvilo.config.yml
paqvilo mirage stop --config paqvilo.config.yml
```

With `portals: all` one command starts, lists or stops the whole set; without it, add `--portals all` to `start` and
`stop`. `stop --site service` ends one organization while the others go on. `start` then brings it back and leaves the
running ones as they are; `start --portals selected --site service` starts only that one.

| Key               | Meaning                                                                                                                                             |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sites`           | The sites, each with an organization of its own. A site belongs to one tenant at most.                                                              |
| `authority`       | The site whose runtime signs everybody in. Default: the first of `sites`.                                                                           |
| `tenantId`        | The tenant in the authority. Default: a GUID derived from the tenant's name.                                                                        |
| `publicAuthority` | A public name for the sign-in, such as `https://login.microsoftonline.com`. See [public names](dataverse-api.md#public-names-through-your-gateway). |
| `users`           | The people, as in [`dataverse.users`](dataverse-api.md#users-roles-and-privileges). `objectId` identifies a person in every organization.           |
| `applications`    | The application registrations, as in `dataverse.applications`.                                                                                      |

- **One process for each organization.** The runtimes share no rows, secrets of providers or plug-in state. A crash or a
  reset of one leaves the others as they are. They need a fixed `dataverse.port` each (with `tls: true` also a
  `tlsPort`), because the authority and the organizations know each other's address before the start.
- **Tokens.** A person signs in once at the authority. The application then asks it for a token for each organization,
  with the refresh token or on behalf of the person. Each organization takes only a token for its own address, signed by
  the authority's key, and refuses the token of another one with 401.
- **People.** An organization finds the person by the object ID. Its user row has an ID of its own. To give somebody
  other roles in one organization, repeat the user under that site's `dataverse.users` with the other `roles`. A site
  cannot add a person or an application that the tenant does not have.
- **Server time.** `mirage time set` without `--site` moves the authority and all organizations together
  ([several organizations](time.md#several-organizations)).
- **Public names.** List each organization's own under its site's `dataverse.publicOrigins`.
- **Ports.** The authority of the first tenant has the default `mirage.port`. Every other site takes a free one unless it
  names its own.
- **Restart.** The authority makes a new key at each start, as every runtime does, so people sign in again after its
  restart. The organizations read the new key by themselves when the first new token arrives; until then they still take
  tokens of the old key that have not expired. While the authority is not running, a token whose key an
  organization has not read yet gets 503 with the address of the authority. Tokens with a known key go on working.
- **Managed identities** belong to one organization and get tokens for it only. An identity of the authority's site
  can also get tokens for the others.
- **Limits.** `users` and `applications` of the tenant are the same for all its sites. A site of
  [`organizations`](#shared-organizations) or one that uses a project file (`mirage.project`) cannot be in a tenant;
  [link project files by hand](dataverse-api.md#link-runtimes-by-hand). A companion service with a `clientId` needs
  `secretEnvironmentVariable`, except on the authority's site. Do not change a port with `--dataverse-port`.

## What status shows

Under each runtime, `status` prints what it runs, and the same facts are in `sessions[].running` of `status --json`:

```text
profile billing · persona manager · plug-ins clr (steps: 4 clr, 1 placeholder) · companions ready (worker) · up 5m 12s · paqvilo 1.0.1
configuration changed since start (uploadedAssemblies): restart needed
```

- `profile` is the [startup profile](data-packs.md#startup-profiles), or `none`.
- `persona` is the profile's default persona, else the configured visitor, else `anonymous`. A standalone runtime has no
  portal visitor and prints none.
- `plug-ins` is the `uploadedAssemblies` setting and how the registered steps run now, with the choices made in `/_sim/`.
- `companions` lists the [companion services](data-packs.md#companion-services) and whether they are `starting`, `ready`
  or `stopped`.
- The second line appears when the catalogue, `paqvilo.config.local.yml` or the project file no longer give the settings
  the runtime was started with (`running.configuration.settings` names them, never their values). Files that can no
  longer be loaded are reported as well. Stop the runtime and start it again. Data packs and Solution files are not part
  of this check: the runtime reloads them or reports their drift itself.

`start`, `dev` and [`whoami`](runtime-identity.md#what-it-runs) print the same facts; `whoami` adds the state file. A
runtime that does not answer is listed with what its discovery record said when it started, without the configuration
check. A stopped runtime is not listed.

A runtime that is shutting down is listed as `stopping` (`stopping: true` and `ready: false` in `--json`) until it ends.
A further `stop` waits for it. The discovery file of a runtime that is gone is removed, also when another program now has
its process ID.

## Which runtimes status and stop select

With `--project F`, `status` and `stop` select the runtimes started for F, also one that a start recorded for a site
other than the default; add `--site` to keep only that site's. Otherwise they select the catalogue site
that `--config` and `--site` name (default `./paqvilo.config.yml` and its default site; every site when the catalogue
sets `portals: all` or `PAQVILO_PORTALS=all`), plus the runtimes of the project that site maps with `mirage.project`. A
runtime started with `--project` and no `--config`, for a project no site maps, belongs to its project file only.

A runtime started with `--project` and no `--site` belongs to its project file and to the one site that maps that file
(compared as a real path), so `stop --site` finds it although its record names the catalogue's default site or none. The
default site does not select it, with or without `--site default-site`: it is listed under `others` there. When two or
more sites map the file, select it with `--project`; only the default site it was recorded for also selects it, when
that site is one of them, since the runtime took its settings. A project that no site maps keeps its record: a runtime
recorded for the default site is still selected there. The printed stop command of such a runtime names no `--site`. The
setup page shows it as the preview of the site that owns it. A runtime started with `--site` belongs to the site named.
A record without a note of `--site` stays with the site it names; select its runtime with `--project`.

`status`, `stop` and the list of runtimes outside a selection name such a runtime by the site that maps its project, not
by the default site its record holds (`site` in `--json`, `[site]` in text). When several sites map the file, the project
file names it (`site: null`). The record itself is not rewritten. The progress lines of such a start, its `launch.scope` in
`--json` and `mirage dev` name the mapping site too. A start without `--config` for a project that no site maps is named
by its project file.

A `--runtime model-driven` or `--runtime dataverse-api` start for a catalogue site (`--config`/`--site`, no
`--project`) uses that site's Mirage settings (Solution roots, data packs, port) and belongs to that site, so
`status --site` and `stop --site` find it. A `--runtime` start with none of `--config`, `--site` and `--project` belongs
to the folder it was started in: `status` and `stop` without selectors select it there, so a bare `stop` stops it.
`status` labels each runtime with the site it was started for (`[a]`), also when two sites share a source folder.

`stop` with `--port` also selects the runtime recorded for that site or project on that port when its runtime kind,
source or project was changed in the files since the start. A site that was renamed or removed since the start
is still selected by its old name.

`stop` ends a runtime only when its record confirms every selector you give: `--config`, `--site`, `--project`,
`--portal`, `--repo` (or `PAQVILO_REPO`), `--env`, `--source-profile`, `--source`, `--runtime`, `--state`,
`--solution-root` and `--port`. For a member of a shared organization, `--port` is that member's own port. A runtime
started by an earlier version has no environment in its record, so stop it without `--env`.

With `--port`, `stop` exits 0 only when no Mirage is left on that port of `127.0.0.1`. When one still answers there
because the other selectors do not confirm it (another `--source`, `--config` or repository than its start had), `stop`
leaves it running, exits with status 2 and names it: `MIRAGE_STOP_PORT_IN_USE` under `errors` in `--json`, with its
address, its source folder and the command that stops it. A runtime recorded in a folder that this `stop` does not read,
and a foreground `mirage serve`, are named by their address and the name of their source folder. A server that is not
Mirage is ignored.

`stop` acts only on selected background runtimes whose ownership it can verify on this host. When a selected one cannot be
verified, or still runs after `--timeout`, `stop` leaves it running, reports it and exits with status 2. Both commands report
other toolkit-owned runtimes in the same state folder under `others`, each with the `status` command that selects it.

A runtime ends with the command that owns it. When a `mirage dev`, `mirage serve` or `mirage demo` command is killed, its
runtime saves its state, releases the state file and ends its companion services and the Code App dev servers of that
command, as it does when its terminal closes. Windows ends the runtime of a killed `mirage serve` or `mirage demo`
together with the command, without that order: its services then end by themselves, and the next start takes over the
state file. A runtime of `mirage start`, or one that another program started with
`mirage/cli.mjs`, has no such owner and keeps running.

The services and dev servers of a killed runtime [end with it](data-packs.md#companion-services). `stop` also ends those
that are left in the state folder, for example because their watchdog was killed too. `--json` lists them under
`endedServices`. A process group that cannot be identified as the recorded one, or does not end, is left alone and listed
under `keptServices`. The next `start` does the same.

A foreground `mirage serve` process has no ownership record. `status` labels it `foreground` and `stop` reports its URL
and PID under `foreground` in `--json` and leaves it running. End it with **Ctrl+C** in its terminal, or send `SIGINT`,
`SIGTERM` or `SIGHUP` to the `paqvilo` process you started (macOS and Linux). On Windows **Ctrl+Break** stops
`mirage serve` and `mirage dev` like **Ctrl+C**. Closing the terminal window stops them too, but Windows gives
`mirage serve` only about five seconds to end. Requests, background jobs and saves that need longer are cut off, and the
discovery file `session-<pid>.json` can stay. Use **Ctrl+C** to let `mirage serve` finish its work.

A graceful stop finishes the background jobs and saves that are pending. When it takes longer than a few seconds,
`mirage serve`, `mirage dev` and `mirage stop` say on stderr what they wait for, with a count: requests, background
jobs, saves, companion services, dev servers and plug-in hosts. The line is repeated every 30 seconds. `--json` output on
stdout does not change. To end a stop without waiting:

- `mirage serve`: press **Ctrl+C** again. The line says how often: the runtime absorbs the second signal and exits at the
  third, and on macOS and Linux the command itself repeats the first one after a second.
- `mirage dev` and `mirage stop`: press **Ctrl+C** while they wait. The runtime then has 5 seconds before it is ended.

`mirage stop --timeout <seconds>` (1–3600) limits the wait, so a script or CI step cannot hang. After the limit it
signals nothing: a runtime that still runs keeps running and keeps its records, and `stop` exits with status 2 and names
its PID, address and the next step (`remaining` with `timedOut: true` and `MIRAGE_STOP_TIMEOUT` under `errors` in
`--json`). Run the stop again without `--timeout` to wait for it, or end that process yourself. Without the option there
is no limit.

`mirage stop` stops the selected runtimes at the same time. It names a runtime that has not answered the request to stop,
and that runtime does not hold up the others.

Jobs that did not run stay saved and run after the next start.

If the `--config` file has since been removed, `status` and `stop` still select the runtimes recorded for it. `stop` prints
`Stopped 1 toolkit-owned Mirage session(s) for the removed catalogue <path>.` and one `stopped <url>` line per runtime.

Ownership records and discovery files (`session-<pid>.json`) name the host that wrote them (`<platform>/<machine
name>`), because a process ID means nothing on another host: Windows and WSL, or runners that share one checkout or home
folder. A record or discovery file from another host is not listed by `status`, is never part of a `status` or `stop`
selection, is never pruned, removed or signalled, and no shutdown request is sent to its URL. `stop` keeps it and
reports it under `unverified` with `foreignHost: true` and the reason `it was started on <host>; stop it there. If it no
longer runs on <host> (the host was renamed or removed), delete its entry from <ownership file>`. `stop` exits 2 only
for a selected runtime of this host that it could not verify or that outlasted `--timeout`, never because of another
host's record, also one with the same PID number. A `start` on its state file is refused with `Mirage pid <n> on <host> is recorded for state file
<file>; this host cannot see or stop that process.` followed by the same ways out. Offline state writes (`mirage data`
imports and scaffolds) refuse such a state file too. A record or discovery file without a host counts as this host's.

A record stamped with this platform under another machine name, written before the machine's name changed (macOS
renames itself with the network), counts as this host's while its process runs here with its full recorded identity:
on Windows the runtime's random start token, on macOS its start time. Linux records keep their host, because containers
on one kernel share PID numbers and start times. Offline state writes do not make this exception: they refuse the state
file of any record stamped with another host name.

The sessions `status --json` and `start --json` report carry no `host` field; the stop reason and the start refusal
name the host.

`status` notes a runtime it lists as ready from its record that did not answer this status in time:
`the runtime did not answer this status in time, so its site, pages and preset are not shown; run the status again`.

`paqvilo mirage portal-matrix --project <project.yml> --out .paqvilo/matrix` (or `--config <catalogue>`) reports
import, bootstrap and render coverage for every declared portal, each runtime on its own temporary state. A `--preset`
or `--env` for a portal or site that does not exist is refused before the first stage. A successful
import or configured route is not proof of live navigation or parity. Embedding code binds the same per-site defaults
with `createMirageContext({ config, site, env, repo })`. Project-specific acceptance tests belong in the project's own
package.
