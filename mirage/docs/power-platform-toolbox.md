# Power Platform ToolBox

[Power Platform ToolBox](https://github.com/PowerPlatformToolBox) (PPTB) runs community tools against a Dataverse
connection. Pointed at a Mirage organization, a tool reads and writes simulated data, so you can try it, or test a tool
you are writing, before it touches an environment.

**Status:** Mirage answers the requests PPTB sends for its tools, but PPTB (checked at `desktop-app` `f59cbca`) accepts
only hosted organization URLs. It always connects to port 443, signs in only through `login.microsoftonline.com` and
sends no PKCE in interactive sign-in. Until PPTB accepts a loopback organization URL and takes its token authority from
it, a Mirage connection cannot be added.

## What a tool can rely on

PPTB's own request code, and the data code of three published tools, were run against Mirage organizations:

- **Every `dataverseAPI` method:**
  - CRUD, FetchXML (with paging cookies and aggregates) and OData queries (`@odata.nextLink`);
  - metadata reads (every `getEntityRelatedMetadata` segment, `Privileges` included) and `$metadata`;
  - table, column, relationship and option set writes, and the option value actions;
  - bound and unbound actions and functions, `createMultiple` and `updateMultiple`;
  - `associate` and `disassociate`, `executeBatch` and `executeTransaction` (with `$1` references);
  - `publishCustomizations`, and `deploySolution` with `getImportJobStatus`;
  - impersonation (`CallerObjectId`) and the user picker.
- **Headers a tool may add:** `MSCRM.BypassCustomPluginExecution`, `MSCRM.SuppressDuplicateDetection`, `If-Match`,
  `MSCRM.SolutionUniqueName` and `MSCRM.MergeLabels`.
- **Sign-in:** client secret, username and password, and interactive sign-in with silent refresh.
- **Published tools:**
  - ERD Generator lists the organization's solutions and reads their tables, columns and relationships.
  - Plugin Registration lists assemblies, types, steps and messages, and registers, edits, disables, enables and
    deletes steps, images, secure configurations and web hooks.
  - Data Migrator copies records between two organizations. Its create operation lets the target assign new ids, as it
    does against a hosted environment; Mirage keeps an id a client sends on create or in an upsert `PATCH`.

What Mirage answers is described in [Dataverse API](dataverse-api.md). A tool that passes here has not been proven
against a hosted environment.

## Prepare the organization

Use a project with an API-only runtime and a fixed port, because a PPTB connection stores the URL:

```yaml
version: 2
runtime:
  kind: dataverse-api
# Omit simulation to keep changes in private local state with schema changes allowed (metadata tools, solution
# imports); dry-run keeps record edits in memory and refuses schema changes.
dataverse:
  enabled: true
  port: 5555
  applications:
    - appId: 22222222-2222-2222-2222-222222222222
      displayName: Toolbox client
      secretEnvironmentVariable: SIM_CLIENT_SECRET
      roles: ['System Administrator']
    # PPTB's interactive and username/password sign-in use this client id when the connection names none.
    - appId: 51f81489-12ee-4a9e-aaae-a2591f45987d
      displayName: Toolbox interactive sign-in
      publicClient: true
  users:
    - domainname: maker@example.test
      fullname: Maker User
      objectId: 33333333-3333-3333-3333-333333333333
      roles: ['System Customizer']
```

Add `solutions` and `dataPacks` to load your own tables and data ([standalone organization](standalone-organization.md)).
Each Solution folder with a manifest is listed as a solution with its publisher and root tables, so solution-centric
tools find it.

Set the application's secret in the same shell first (`export SIM_CLIENT_SECRET=…`, or `$env:SIM_CLIENT_SECRET = '…'` in
PowerShell): Mirage reads it at the start and warns when it is not set.

Start the runtime with `paqvilo mirage serve --project mirage.project.yml`, or with `mirage start` to run it in the
background. A catalogue site works the same way with `dataverse` in its `mirage` settings, on the Power Pages host or
with `--runtime dataverse-api` or `model-driven`. Then read the connection values from the `dataverse` block of the
`serve --json` report, from `mirage status`, from `GET /_sim/api/dataverse` on the administration address, or from
**Organization identity & API** in `/_sim/`:

| PPTB field           | Mirage value                                                   |
| -------------------- | -------------------------------------------------------------- |
| Environment URL      | `origin`, for example `http://127.0.0.1:5555`                  |
| Tenant id            | `tenantId` (or leave PPTB's default, `organizations`)          |
| Client id and secret | The application's `appId` and the value of `SIM_CLIENT_SECRET` |

Once PPTB takes the token authority from the organization, it reads it
from `<origin>/<tenantId>/v2.0/.well-known/openid-configuration`. Nothing needs to be trusted: the http listener serves
the API, the token endpoints and the account picker.

Sign-in notes:

- **Interactive:** sign-in opens Mirage's account picker in your browser. The picker lists the configured users and
  preselects the connection's username.
- **Username and password:** set a password for the user with `PATCH /_sim/api/dataverse/users/<systemuserid>`
  `{ "password": "…" }` first.
- **Impersonation:** the user picker offers enabled users with an object id. Impersonation needs a caller with
  `prvActOnBehalfOfAnotherUser` (System Administrator).
- **Tokens:** tokens live in memory. After a Mirage restart, reconnect in PPTB.

Over https (`tls: true`), PPTB would use `tlsOrigin` and trust `trustCertificateFile` through its CA bundle setting. A
dry run makes a new CA at each start, which you save from `GET /_sim/api/dataverse/certificate`. Interactive sign-in
over https also needs your browser to trust that CA, which Mirage never installs, so prefer the http origin.

## Where Mirage can run

PPTB reaches Mirage through a loopback address on its own machine. Mirage answers only loopback host names
(`127.0.0.1`, `localhost`) and refuses any other with 403, so that a page on another site cannot reach it by a DNS
name. Within that rule these setups were run with PPTB's code:

| Where Mirage runs                        | How PPTB reaches it                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The same machine                         | `http://127.0.0.1:<port>` or `http://localhost:<port>`, from `serve` or `start` (`dev` starts the same runtime and opens a browser).                                                                                                                                                                                                                                  |
| Docker on the same machine               | Publish `dataverse.port` (and `tlsPort`) as `127.0.0.1:P:P` beside the Paqvilo image's ephemeral range, and use `http://127.0.0.1:P`. The container reports its own paths: the trust file is the same file under your mounted project, or `GET /_sim/api/dataverse/certificate`. `docker compose` with the catalogue's `dataverse.port` published works the same way. |
| Another machine, a VM or a dev container | Forward the API port to your loopback, for example `ssh -L 6555:127.0.0.1:5555 user@vm` or a VS Code port forward, and use the forwarded `http://127.0.0.1:<local port>`. The local port may differ. Forward only the API port; the account picker is served on it too.                                                                                               |

Not supported: a public or LAN address, a cloud dev environment's forwarded `https://…` name, `host.docker.internal` and
an IPv6-only `[::1]` address (Mirage listens on IPv4). Two or more organizations at once work, each on its own port, as
PPTB's secondary connections need.

## Where it stops

- **Dataverse Web API only:** PPTB's Power Platform, Azure and Graph API features have no local counterpart. Mirage
  issues no token for their scopes (`AADSTS70011`), so a tool that calls them on a Mirage connection fails at sign-in
  and never reaches the hosted service.
- **Schema changes need a level:** a dry run refuses table, column, relationship and option set writes and
  `ImportSolution`. Omit `simulation`, or use `deep` with a pack `schemaPath`; see
  [simulation levels](simulation-levels.md).
- **The `simulation` level writes only owned tables:** every table a write touches needs a pack DATA owner, the tables
  the platform writes beside it included. An account create also writes two `customeraddress` rows, so it fails with
  `0x80040216` ("Table customeraddress has no declared writable pack DATA file") until that table has an owner too.
- **Failures are traced:** each refused token and failed request is listed in `GET /_sim/api/diagnostics` as
  `DATAVERSE_API` with its path, status and reason, or the refused client id with the error code or a hint.
- **Entity set names:** PPTB guesses set names from logical names. A table whose set name is irregular (for example
  `systemuserroles`, whose set is `systemuserrolescollection`) answers 404 in Mirage, as it does in a hosted
  environment.
- **Bulk writes:** they take a few milliseconds per row, plus the run time of any registered plug-in step.
