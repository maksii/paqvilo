# Power Platform ToolBox over Mirage: findings and tasks

These findings describe what it takes to run [Power Platform ToolBox](https://github.com/PowerPlatformToolBox) (PPTB)
tools against a Mirage organization, so that a tool can be tried on simulated data before it touches an environment.
They were checked on 2026-11-29 against PPTB `desktop-app` commit `f59cbca` (2026-11-19), the Power-Maverick
`PPTB-Tools` repository at `cae2ee5` and Paqvilo 0.9.9. Paths and line numbers below refer to those commits; re-check
them before editing.

The tasks in [PPTB changes](#pptb-changes) belong to the PPTB repository. Mirage's side is done; see
[what Mirage changed](#what-mirage-changed) and the user guide,
[Power Platform ToolBox](../../mirage/docs/power-platform-toolbox.md). Once T1 to T4 are in PPTB, a Mirage connection
needs no further Mirage change.

## Summary

- **Mirage answers what PPTB and its tools send.** Four rounds ran PPTB's own code against Mirage organizations, with
  only T1 applied and the sign-in calls made as T3 describes:
  - **Round 1:** every `dataverseAPI` read and record call: 50 of 51 calls succeeded, and the last correctly answered
    `0x80040217 … Does Not Exist` for a deleted row.
  - **Round 2:** the 16 metadata write methods, the option value actions, `updateMultiple`, FetchXML paging, extra
    headers, impersonation and `$batch` references: 61 of 63; the other two are T10 and a test that expected a throw
    where PPTB returns a 400 part.
  - **Round 3:** client secret, username and password, interactive and the legacy refresh, each with the tenant id and
    `organizations`; a trailing slash and `localhost` in the URL; the account picker in a real browser: 15 of 15.
  - **Round 4:** the data code of three published tools (ERD Generator, Plugin Registration and Data Migrator), over
    two organizations at once: 40 of 40.
  - **Setups:** the rounds were repeated across runtime kinds, simulation levels, lifecycles, Docker and port
    forwards; see [coverage](#coverage).
- **PPTB cannot reach Mirage today.** Every blocker is in PPTB:
  - the URL allow-list;
  - the https-only Test connection;
  - the fixed port 443;
  - the fixed Entra authority;
  - interactive sign-in without PKCE.

  No change to Mirage can work around them safely. Mirage cannot listen on 443 without elevated rights, and must not
  answer for `login.microsoftonline.com`.

- **Recommended connection:** an `http://127.0.0.1:<port>` organization URL, with the token authority described by
  Mirage's own discovery document (T3). It needs no certificate in Node or in the browser that shows the account picker.

## How it was verified

The harness is not part of either repository (PPTB is GPL-3.0; Paqvilo does not vendor its code). To repeat it:

1. **Prepare PPTB's code.** Clone `PowerPlatformToolBox/desktop-app` and copy `src/` to a scratch folder. Apply the T1
   change to `src/main/managers/dataverseManager.ts`.
2. **Load it in Node.** Use a Node module hook that:
   - transpiles `.ts` files with `typescript.transpileModule` and resolves extensionless imports;
   - replaces `./authManager`, `./connectionsManager`, `./proxyManager` and `../../common/logger` with stubs.

   The `AuthManager` stub calls `@azure/msal-node` 7.2.2 the way `authManager.ts` does, with the T3 authority.

3. **Run the published tools.** Install a `window.dataverseAPI` object that maps each tool call to `DataverseManager` for
   the connection slot it names, as `toolPreloadBridge.ts` does. Then import the tools' own `DataverseClient.ts` and
   `MigrationEngine.ts`, stubbing `axios` (used only outside PPTB).
4. **Start Mirage.** Run `paqvilo mirage serve --project mirage.project.yml` with `runtime.kind: dataverse-api`, fixed
   `port`/`tlsPort`, an application with the System Administrator role, the public client `51f81489-…` (PPTB's default)
   and interactive users. Round 4 used two runtimes loaded from `examples/project`.

`mirage/test/dataverse-pptb-client.test.mjs` and `mirage/test/dataverse-source-solutions.test.mjs` replay the request
shapes Mirage had to change for.

## Coverage

Each row ran the rounds named (1: every `dataverseAPI` read and record call; 2: metadata writes and the rest of the
API; 3: every sign-in flow; 4: the three published tools) with PPTB's code against the setup described. A tool round
needs a source organization with data, so it ran where one was loaded.

| Setup                                                                                   | Rounds          | Result                                                                     |
| --------------------------------------------------------------------------------------- | --------------- | -------------------------------------------------------------------------- |
| `dataverse-api` project, `serve`, dry run, http and https                               | 1               | Pass                                                                       |
| `dataverse-api` project, `serve`, private local state (no `simulation`), http and https | 1, 2, 3         | Pass                                                                       |
| `dataverse-api` project with Solution folders and a pack, dry run                       | 4               | Pass                                                                       |
| `deep` level with a pack `schemaPath`                                                   | Solution deploy | Pass                                                                       |
| `simulation` level with pack DATA owners                                                | Record writes   | Pass for owned tables; others refused with `0x80040216` naming the table   |
| Power Pages host (catalogue site with `dataverse`), `serve`                             | 1, 2, 3, 4      | Pass                                                                       |
| Catalogue site with `--runtime dataverse-api`                                           | 1, 4            | Pass                                                                       |
| `model-driven` project, background `start`, `status`, `stop`                            | 1, 4            | Pass                                                                       |
| Restart of a local-state runtime                                                        | Sign-in         | Ports, tenant, CA and records kept; a stored token answers 401 (T5)        |
| Docker container (image of the Docker branch), dry run and local state, http and https  | 1, 2, 3, 4      | Pass, with three containers running at once                                |
| `docker compose` (the shipped example) with a Power Pages catalogue                     | 1, 3, 4         | Pass                                                                       |
| A forward to another local port (as `ssh -L 6555:127.0.0.1:5555`)                       | 1, 3            | Pass                                                                       |
| `localhost` instead of `127.0.0.1`, a trailing slash in the URL                         | 3               | Pass                                                                       |
| Interactive sign-in in a real browser, host and Docker                                  | 3               | Pass over http; over https the browser refuses the untrusted CA            |
| A non-loopback host name (LAN, `*.app.github.dev`, `host.docker.internal`)              | Token, WhoAmI   | Refused with 403 by design (DNS rebinding guard)                           |
| `[::1]`                                                                                 | Token, WhoAmI   | The name is accepted, but Mirage listens on IPv4 only, so connections fail |
| Power Platform, Graph and ARM scopes at Mirage's authority                              | Token           | Refused with `AADSTS70011`; no token for a hosted service                  |
| Load: 100 parallel reads, 50 parallel creates, `CreateMultiple` of 1,000 rows           | —               | 15 ms; 0.8 s; about 7 s in an empty dry-run organization                   |

PPTB's other access paths need no separate run:

- **.NET worker tools:** these get neither a token nor the organization URL. The worker asks the tool's page over
  JSON-RPC, and the page calls `dataverseAPI` (`src/main/managers/workerProcessManager.ts:148-167`,
  `src/common/types/workerToolApiClient.ts:225-235`).
- **Headless (MCP) tools:** these call the same `DataverseManager` methods
  (`src/main/mcp/headlessToolRuntime.ts:398-424`).

Not run here: PPTB or Mirage on Windows, and Mirage in WSL 2. Those hosts use the same code paths. Docker Desktop on
Windows publishes `127.0.0.1` ports as on macOS. Under WSL 2 the Windows side reaches a WSL listener on `127.0.0.1` only
through WSL's localhost forwarding; if that is off, use Docker or a port forward. The Docker image is on the unmerged
`ai/paqvilo-docker-support-1472d9` branch. Its runs used that branch merged with this work.

## PPTB changes

Each task names the files to change, the change and how to check it.

| Task | What                                                  | Needed for                  |
| ---- | ----------------------------------------------------- | --------------------------- |
| T1   | Use the URL's scheme and port                         | Any Mirage connection       |
| T2   | Accept loopback URLs in validation and Test           | Any Mirage connection       |
| T3   | Take the authority from the organization              | Any Mirage connection       |
| T4   | Send PKCE in interactive sign-in                      | Interactive sign-in         |
| T5   | Re-acquire the token once after a 401                 | Defect, also against hosted |
| T6   | Read entity set names instead of guessing             | Defect, also against hosted |
| T7   | Return the import job id from `deploySolution`        | Defect, also against hosted |
| T8   | Return the column id from `createAttribute`           | Defect, also against hosted |
| T9   | Create multi-table lookups with the documented action | Defect, also against hosted |
| T10  | Document the local simulator connection               | Users                       |
| T11  | Keep hosted-only APIs off loopback connections        | Safety                      |

### T1. Use the connection URL's scheme and port for Dataverse requests

- **Where:** these call `https.request` with `port: 443`:
  - `src/main/managers/dataverseManager.ts:805` (`getCSDLDocument`) and `:900` (`makeHttpRequest`);
  - `src/main/managers/authManager.ts:846` (`makeHttpsRequest`) and `:885` (`makeAuthenticatedRequest`, used by
    `testConnection` and `validateEnvironmentAccess`);
  - `authManager.ts:225` (`makeMsalRequest`, the MSAL network client): it keeps the URL's port but always uses
    `https.request`, so it must switch too for the http route of T3.

  `src/main/managers/powerplatformManager.ts:347` targets the fixed Power Platform API host and needs no change.

- **Change:** Take the port from the URL (`urlObj.port`, else 443 for https and 80 for http). Choose `http.request` only
  when the URL is `http:` and its host is loopback (`127.0.0.1`, `localhost` or `[::1]`). Refuse `http:` for any other
  host. The patch used for the verification:

  ```ts
  import * as http from 'http';
  import * as https from 'https';

  /** Port and transport of a Dataverse URL: the URL's own port and scheme, http only for a loopback host. */
  function dataverseTransport(urlObj: URL): { port: number; request: typeof https.request } {
    const loopback = urlObj.hostname === '127.0.0.1' || urlObj.hostname === 'localhost' || urlObj.hostname === '[::1]';
    if (urlObj.protocol === 'http:' && !loopback)
      throw new Error('Dataverse URLs must use https unless they name a loopback host.');
    const plain = urlObj.protocol === 'http:';
    return {
      port: urlObj.port ? Number(urlObj.port) : plain ? 80 : 443,
      request: (plain ? http.request : https.request) as typeof https.request,
    };
  }
  // ...port: dataverseTransport(urlObj).port, ... const req = dataverseTransport(urlObj).request(options, ...)
  ```

  Put the helper in a shared module (for example `src/main/utils/dataverseUrl.ts`) and use it in all three places.

- **Proxy:** `ProxyManager.getAgentForUrl` already returns `undefined` for `http:` direct connections, which
  `http.request` accepts. With a proxy configured it returns a proxy agent unless the host matches the no-proxy list
  (`proxyManager.ts:367-392`), so make loopback hosts always bypass the proxy.
- **Check:**
  - New unit tests in `tests/unit/main/managers/` that start a loopback `http.createServer` and an
    `https.createServer` on port 0, and assert that `makeHttpRequest`, `getCSDLDocument`, `testConnection` and the MSAL
    network client reach them.
  - A test that an `http://` URL with a non-loopback host is refused before any socket opens.
  - The existing tests (`dataverseBatch.test.ts`, `dataverseCsdl.test.ts`, `dataverseUserSearch.test.ts`) still pass.

### T2. Accept loopback organization URLs in validation and Test connection

- **Where:**
  - `src/renderer/modules/connectionManagement.ts:1774` (`DATAVERSE_HOST_PATTERN`) and `isValidDataverseUrl` (about
    `:1781`) reject every host but the hosted clouds. The check runs for the connection form and for connection strings
    (`validateConnectionPayload`, `:1792-1838`).
  - `src/main/managers/authManager.ts:791` (`testConnection`) requires `https://`.
- **Change:**
  - Accept `http://` or `https://` URLs whose host is `127.0.0.1`, `localhost` or `[::1]`, with any port and an optional
    trailing slash, as an explicit local simulator kind. Keep the hosted-cloud pattern and `https` for every other host.
  - Mirror the same rule in `testConnection`.
  - Show the environment as `Dev`, and consider a visible "Local simulator" badge so nobody mistakes it for a hosted
    environment.
  - The main-process `ADD_CONNECTION` handler (`src/main/index.ts:925-928`) and JSON import
    (`connectionsManager.ts:345-467`) store URLs unchecked. Add the same check there, so an imported connection cannot
    carry a URL the form would refuse.
- **Check:**
  - Renderer unit tests for `isValidDataverseUrl`: `http://127.0.0.1:5555` and `https://localhost:5556/` accepted;
    `http://org.crm.dynamics.com` and `http://192.168.1.5:5555` refused.
  - Main-process tests for `testConnection` and import with the same cases.

### T3. Take the token authority from the organization for a loopback connection

- **Where:**
  - `src/main/managers/authManager.ts:274` (`getConfidentialApp`) and `:310` (`getMsalApp`) hard-code
    `https://login.microsoftonline.com/${tenantId}`.
  - `:1088` (`refreshAccessToken`) hard-codes the Entra token endpoint.
  - `src/common/types/connection.ts:24-62` has no authority field.
- **Change (recommended, http):** for a loopback `http://` connection:
  1. Strip a trailing slash from `connection.url`, giving `<origin>`.
  2. Fetch `<origin>/<tenant>/v2.0/.well-known/openid-configuration`, where `<tenant>` is the connection's tenant id or
     `organizations`.
  3. Build the MSAL application with `authority: "https://" + host + "/" + tenant`,
     `knownAuthorities: [host]` and `authorityMetadata: <the document text>`. MSAL refuses an `http` authority URL, but
     it never contacts this one: it reads the endpoints from `authorityMetadata`, which are all on `<origin>`.
  4. Leave the scopes as they are (`<url>/.default`, `<url>/user_impersonation`). Mirage also accepts the doubled slash a
     trailing-slash URL produces.
  5. Use the document's `token_endpoint` in `refreshAccessToken`.
  6. Keep the Azure and Graph API flows (`authManager.ts:68`, `:142`, `:170`) on Entra: they have no local counterpart.
     Never send a loopback connection's token anywhere else.
- **Why http:** interactive sign-in opens the authorization URL in the user's browser. Over https that browser must
  trust Mirage's CA, which Mirage never installs into the operating system store. Verified: the browser refused
  `https://127.0.0.1:5556/…/authorize` with `ERR_CERT_AUTHORITY_INVALID`, while the http picker posted and delivered
  the code and state to PPTB's loopback listener. The http route also needs no CA bundle for MSAL and Node.
- **Alternative (https):** with Mirage's `tls: true`, use `<tlsOrigin>/<tenant>` as the MSAL authority with
  `knownAuthorities: [host]`, and trust Mirage's CA through the existing CA bundle setting.
  - `ProxyManager.createDirectAgent` (`proxyManager.ts:546-570`) applies `caBundlePath` to direct https connections,
    and MSAL's network client uses that agent (`authManager.ts:217-258`).
  - The file is Mirage's `trustCertificateFile`, or in dry run the PEM from `GET /_sim/api/dataverse/certificate`.
  - Client secret and username/password work this way. Interactive sign-in needs the browser to trust the CA too.
- **Check:**
  - A unit test that builds both MSAL applications for a loopback connection from a stubbed discovery document, and
    asserts `authority`, `knownAuthorities` and `authorityMetadata`.
  - A test that a non-loopback connection never takes this path.
  - A manual run against `paqvilo mirage serve` for each authentication type. Its acceptance: `testConnection` succeeds,
    and a tool's `dataverseAPI.retrieveMultiple` returns rows.

### T4. Send PKCE in the interactive Dataverse sign-in

- **Where:** `src/main/managers/authManager.ts:350-364` calls `getAuthCodeUrl` without `codeChallenge`, and `:533-539`
  calls `acquireTokenByCode` without `codeVerifier`. PPTB's Azure API sign-in in the same file (`:139-173`) already
  does both.
- **Change:** Generate a verifier, for example with `CryptoProvider.generatePkceCodes()` from `@azure/msal-node`. Send
  `codeChallenge` with `codeChallengeMethod: "S256"`, and pass `codeVerifier` when redeeming the code.
- **Why:** Entra recommends PKCE for desktop clients and requires it for single-page applications
  ([authorization code flow](https://learn.microsoft.com/entra/identity-platform/v2-oauth2-auth-code-flow#request-an-authorization-code)).
  Mirage requires it for every public client and refuses the current request with `AADSTS9002325`.
- **Check:** A unit test with a mocked `PublicClientApplication` that asserts the challenge and verifier are passed.
  Interactive sign-in must keep working against Entra.

### T5. Re-acquire the token once after a 401

- **Where:**
  - `src/main/index.ts:1003-1014` reuses a stored token without a network call when it has more than 5 minutes left.
  - `src/main/managers/dataverseManager.ts:177-317` (`getConnectionWithToken`) returns a stored client-secret token
    until it nears expiry.
  - `makeHttpRequest` (`:872-995`) rejects a 401 as a plain error.
- **Change:** When a Dataverse request answers 401:
  - clear the connection's stored token;
  - for a client-secret connection, run the authentication strategy once more and retry the request once;
  - for an interactive connection, surface "reconnect" when the silent call also fails.
- **Why:** Mirage keeps tokens in memory, so a Mirage restart invalidates the stored token. The 401 then carries
  `WWW-Authenticate: Bearer error="invalid_token"` and no body, so PPTB shows only "HTTP 401". Hosted environments
  revoke tokens too (a disabled application user, a changed secret).
- **Check:** A unit test with a server that answers 401 once, then 200, for a client-secret connection.

### T6. Read entity set names instead of guessing them

- **Where:** `src/main/managers/dataverseManager.ts:389-423` (`getEntitySetName`) adds `s`/`es`/`ies` with a small
  exception table. These all use it:
  - `create`, `retrieve`, `update` and `delete`;
  - `fetchXmlQuery`, `execute` (bound), `associate`, `createMultiple` and `updateMultiple`;
  - `formatFunctionParameter` (entity references).
- **Defect:** 8 of Mirage's 177 standard tables get a wrong name. Mirage takes those names from Microsoft's table
  reference, so a hosted environment answers 404 to the same requests:

  | Table                            | Guessed                            | Actual                              |
  | -------------------------------- | ---------------------------------- | ----------------------------------- |
  | `delegatedauthorization`         | `delegatedauthorizations`          | `DelegatedAuthorizations`           |
  | `knowledgearticleviews`          | `knowledgearticleviewses`          | `knowledgearticleviews`             |
  | `languagelocale`                 | `languagelocales`                  | `languagelocale`                    |
  | `principalobjectattributeaccess` | `principalobjectattributeaccesses` | `principalobjectattributeaccessset` |
  | `systemuserprofiles`             | `systemuserprofileses`             | `systemuserprofiles`                |
  | `systemuserroles`                | `systemuserroleses`                | `systemuserrolescollection`         |
  | `teamprofiles`                   | `teamprofileses`                   | `teamprofiles`                      |
  | `teamroles`                      | `teamroleses`                      | `teamrolescollection`               |

  Custom tables are guessed the same way; their set name is whatever the maker chose.

- **Change:** Resolve the set name from `EntityDefinitions(LogicalName='<name>')?$select=EntitySetName`, cached per
  connection, and fall back to the guess only when the read fails. The batch encoder takes URLs from the tool and is
  not affected.
- **Check:** A unit test with a stubbed metadata response for `systemuserroles` that asserts the request goes to
  `systemuserrolescollection`.

### T7. Return the import job id from `deploySolution`

- **Where:** `src/main/managers/dataverseManager.ts:1150-1190` returns the `ImportSolution` response as
  `{ ImportJobId }`. The action answers 204 without a body, so the result is `{}`.
  `packages/types/dataverseAPI.d.ts` (around `:870-900`) shows `result.ImportJobId` in every example.
- **Change:** When `options.importJobId` is missing, generate one (`crypto.randomUUID()`), send it as `ImportJobId` and
  return it. Then `getImportJobStatus(result.ImportJobId)` always has an id to poll.
- **Check:** A unit test that `deploySolution` without options sends an `ImportJobId` and returns the same value.

### T8. Return the column id from `createAttribute`

- **Where:** `src/main/managers/dataverseManager.ts:1001-1004` (`extractIdFromUrl`) returns the first parenthesised
  GUID of the `OData-EntityId` header. `createAttribute` (`:1566-1571`) and `createPolymorphicLookupAttribute` use it.
- **Defect:** creating a column answers
  `OData-EntityId: …/EntityDefinitions(<table id>)/Attributes(<column id>)`, as documented for Dataverse and as Mirage
  answers. `createAttribute` therefore returns the table's id, not the new column's.
- **Change:** Take the last parenthesised GUID: `/\(([0-9a-f-]{36})\)(?!.*\()/i`, or the last match of a global regex.
- **Check:** A unit test with that header asserting the column id is returned.

### T9. Create multi-table lookups with the documented action

- **Where:** `src/main/managers/dataverseManager.ts:1686-1708` (`createPolymorphicLookupAttribute`) posts a
  `LookupAttributeMetadata` with `Targets` to `EntityDefinitions(…)/Attributes`.
- **Defect:** a lookup column is created through a relationship. For a multi-table lookup, use the
  [`CreatePolymorphicLookupAttribute` action](https://learn.microsoft.com/power-apps/developer/data-platform/webapi/multitable-lookup#create-a-multi-table-lookup-column).
  Mirage refuses the Attributes post with 400 `0x80060888` ("A lookup column is created with a one-to-many
  relationship…"), and answers the action.
- **Change:** Build `{ OneToManyRelationships: [one per target, ReferencedEntity = target, ReferencingEntity = table],
Lookup: { SchemaName, DisplayName, RequiredLevel, … }, SolutionUniqueName }` from the method's arguments. POST it to
  `CreatePolymorphicLookupAttribute`, and return the response's `AttributeId` (and `RelationshipIds`).
- **Check:** A unit test of the request body, and a manual run against Mirage or a hosted environment.

### T10. Document the local simulator connection

- **Where:** PPTB's documentation site (`PowerPlatformToolBox/pptb-docs-web`) and the connection dialog help text.
- **Change:** Describe the loopback connection kind and the [user guide](../../mirage/docs/power-platform-toolbox.md).
  Say plainly that a Mirage organization holds simulated data only.

### T11. Keep the hosted-only APIs off loopback connections

- **Where:**
  - `window.powerplatformAPI` (`src/main/toolPreloadBridge.ts:174-188`, IPC `powerplatform.request` at
    `src/main/index.ts:2201-2250`) calls `https://api.powerplatform.com` for any connection. `enabledForPowerPlatformAPI`
    only filters the renderer's pickers (`src/renderer/utils/connectionApis.ts:19-37`).
  - `window.azureAPI` is gated by `enabledForAzureAPI` and `enabledForGraphAPI` (`azureApiManager.ts:225`, `:291`).
- **Change:** For a loopback connection (T2), refuse `powerplatformAPI` and `azureAPI` calls in the main process with a
  clear error ("A local simulator connection has no Power Platform, Azure or Graph API"), and hide those flags in the
  connection dialog.
- **Why:** Mirage has no counterpart for these APIs and issues no token for their scopes (`AADSTS70011`). Without the
  gate, a tool would get an authentication error instead of a clear refusal. A token for a hosted service must never be
  requested on behalf of a local connection.
- **Check:** A unit test that both calls are refused for a loopback connection before any token request.

## What Mirage changed

The verification found these gaps on Mirage's side. They are fixed in 0.9.9 and covered by tests:

- **`Privileges` in table definitions:** `EntityDefinitions` carries `Privileges` (`SecurityPrivilegeMetadata`), also
  under `$select` and as the property path `EntityDefinitions(<key>)/Privileges`, one of PPTB's
  `getEntityRelatedMetadata` segments. Before, the path answered 404 and `$select=Privileges` returned nothing.
- **Relationship keys:** `RelationshipDefinitions(<MetadataId>)` reads a relationship (it answered 404), with or without
  a type cast. `PUT` and `DELETE` accept the `SchemaName='…'` key PPTB sends for a schema name (they answered "does not
  exist").
- **Choice labels on new columns:** a choice column created through the API or a Solution import writes its formatted
  value in record reads and FetchXML, for local and global option sets and after `InsertOptionValue`. It wrote `null`.
- **N:N intersect privileges:** a many-to-many relationship created through the API grants its intersect table's
  privileges, as a Solution-defined one gets them, and deleting it revokes them. Before, even System Administrator could
  not read through the intersect in FetchXML.
- **Solutions from source folders:** each Solution source with a manifest is listed as `solution`, `publisher` and
  `solutioncomponent` rows (its root tables); solution and publisher ids stay the same across restarts. ERD Generator's solution list, Plugin Registration's
  solution picker and any `solutions` query saw nothing before.
- **A CA certificate to trust, without its key:** the https listener's certificate is written alone as
  `dataverse-ca.crt` and reported as `trustCertificateFile`. `GET /_sim/api/dataverse/certificate` serves it at every
  level. Before, the only file to trust held the CA's private key, and a dry run had none.
- **Import job dates:** `importjob` rows carry `createdon` and `modifiedon`, which `getImportJobStatus` selects.
- **Diagnostics with details:** each `DATAVERSE_API` diagnostic in `GET /_sim/api/diagnostics` carries what the API
  logged: a failed request's path (without its query), status and reason, or a refused client id with its hint. Before,
  every entry read only "dataverse request failed".
- **`serve` report of the Power Pages host:** it carries the `dataverse` block (origin, authority, tenant) that a
  standalone runtime's report already had.

Behaviour that stays as it is:

- A dry run refuses schema changes, so table, column, relationship and option set writes and `ImportSolution` need
  `simulation.level: deep` with a pack `schemaPath`, or a project without `simulation` (private local state).
- Mirage requires PKCE from public clients (T4), and tokens do not survive a restart (T5).
- A dry run makes a new CA at each start. This matters only for the https alternative of T3.
- Bulk writes take a few milliseconds per row over HTTP (`CreateMultiple` of 1,000 rows: about 7 s in an empty dry-run
  organization). Each registered plug-in step adds its own run time. 100 parallel reads answer in about 15 ms.

## Open questions for PPTB

- **Loopback connection kind:** should it be a new `authenticationType`, or a flag on the existing types? A flag keeps
  interactive, client-secret and username/password sign-in identical to hosted connections, which is the point of the
  test.
- **Telemetry:** should a loopback connection be excluded from telemetry and from the Power Platform, Azure and Graph
  API features (`enabledForPowerPlatformAPI`, `enabledForAzureAPI`, `enabledForGraphAPI`)? Mirage serves none of them.
