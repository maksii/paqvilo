# Dataverse Web API simulation

Mirage serves a simulated Dataverse organization on its own loopback origin, separate from the portal origin. It runs
[without Power Pages](standalone-organization.md), beside model-driven apps or beside a portal; every surface shares one
organization record pipeline and store. A portal reaches Dataverse tables only through its own `Webapi/<table>/enabled`,
`Webapi/<table>/fields` and table permissions, and its visitor identity and error contracts stay separate from staff
users and application tokens. In the standard model security roles never apply to the portal; under
[enhanced authorization](dataverse-parity.md#enhanced-authorization) they do, through the roles that the web roles map
to. Portal table permissions and web roles do not apply to the staff users and applications of this API.

The reasons behind the separate listeners, token handling and principals-as-rows model are in the
[design decisions](../../docs/design/dataverse-api.md).

This page describes local behaviour. Status codes, error codes and messages come from Microsoft's documentation, private
captures or local choices, and the tests that check them are local contracts, not proof that Dataverse answers the same
way. The recorded parity cases for these surfaces (`mirage/test/parity/cases/dataverse-webapi`, `dataverse-soap` and
`tds-sql`) replay only the requests they name, such as unknown query options, `sharepointdocument` reads, bound lookups,
owner and lookup privileges, hidden columns, bulk and queue messages, the `Microsoft.Xrm.Sdk` serialization of SOAP
values, and TDS scalar expression results compared with Microsoft SQL Server (not with the Dataverse SQL endpoint).
Classic workflows ([workflows](#workflows)) and calculated columns, rollups and cascades
([contract modules](dataverse-contract-modules.md)) have replay cases of their own.

| Surface                    | Path or listener                                                                                                                                                                              |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web API (OData v4)         | `/api/data/v9.x/`: service document, `$metadata`, entity sets, actions and functions, `$batch`                                                                                                |
| SOAP organization service  | `/XRMServices/2011/Organization.svc` and `/web`, used by `ServiceClient` and `CrmServiceClient` ([messages](#soap-organization-service))                                                      |
| Token authority            | `/<tenantId>/oauth2/v2.0/token`, `/authorize`, `/devicecode`, `/logout`, the v1 `oauth2/token` and `oauth2/authorize`, OpenID configuration and JWKS; `common` and `organizations` also match |
| Device sign-in page        | `/common/oauth2/deviceauth`                                                                                                                                                                   |
| Discovery                  | `/api/discovery/v2.0/Instances` and its `$metadata`                                                                                                                                           |
| Dataverse search           | `/api/search/v1.0` and `/api/search/v2.0`                                                                                                                                                     |
| Background operations      | `/api/backgroundoperation/<id>` (status monitor of `Prefer: respond-async` custom API calls)                                                                                                  |
| Managed identity endpoints | `/msi/token` or `/metadata/identity/oauth2/token`, by [mode](#managed-identity-and-federated-credentials)                                                                                     |
| SQL (TDS) endpoint         | A separate loopback TCP listener, reported as `tdsPort` ([SQL endpoint](#sql-tds-endpoint))                                                                                                   |

Check the HTTP status and `Content-Type` before parsing an error. Most JSON errors use the Dataverse `error`
envelope. Routing can fail earlier. For example, `?x=1&x=2` on an entity set returns 400 with top-level `Message`,
`ExceptionMessage`, `ExceptionType`, `StackTrace` and `ErrorCode` fields. The stack trace simulates the service.
A malformed `Prefer` header and an unknown `MSCRMCallerID` also have their own responses, described below.

The JSON reader accepts one leading UTF-8 BOM and keeps numeric literals exactly as sent, so a typed conversion
error echoes your value.

## Enable it

Use **Project setup → Runtime configuration** to enable the HTTP API and choose its port, then restart Mirage. A
standalone project puts `dataverse` at its top level; a catalogue uses `defaults.mirage.dataverse` or
`sites.<id>.mirage.dataverse` (see [configuration](../../docs/configuration.md)). Model-driven staff sessions use the
organization even while the HTTP listener is off.

```yaml
dataverse:
  enabled: true
  port: 0
  tls: false
  tenantId: 11111111-1111-1111-1111-111111111111
  organizationId: 44444444-4444-4444-4444-444444444444
  uniqueName: orgsim
  friendlyName: Simulated environment
  applications:
    - appId: 22222222-2222-2222-2222-222222222222
      displayName: Integration client
      secretEnvironmentVariable: SIM_CLIENT_SECRET
      roles: ['System Administrator']
  users:
    - domainname: maker@example.test
      fullname: Maker User
      objectId: 33333333-3333-3333-3333-333333333333
      roles: ['System Customizer']
```

Unknown keys are refused.

| Key                                                              | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                                                        | A `dataverse` section (or `dataverse: true`) starts the listeners; `enabled` defaults to `true` inside it. No section, `dataverse: false` or `enabled: false` leaves the API off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `port`                                                           | HTTP port. `0` (default) picks an ephemeral port. `Microsoft.PowerPlatform.Dataverse.Client` drops the port: see the client notes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `tls`, `tlsPort`                                                 | `tls: true` adds an `https` listener on `tlsPort` (`0` is ephemeral). The certificate is a self-signed CA name-constrained to the loopback hosts, reused while valid for more than 7 days and regenerated when the hosts change, written to `dataverse-ca.pem` beside the state file under `.paqvilo/` and reported as `certificateFile`. That file also holds the CA's private key and only the current user may read it (on Windows through its own access list); the certificate alone is written beside it as `dataverse-ca.crt` and reported as `trustCertificateFile`, the file to give a client. Dry run has no state file, so the CA stays in memory, a new one is made at each start and no file is written; `GET /_sim/api/dataverse/certificate` serves its certificate at every level. It is never installed into the OS store. |
| `serviceProtection`                                              | `{ requestsPer300s, executionMsPer300s, concurrentRequests }` per user, in a sliding 300-second window. Over the request limit: 429 `0x80072322`; over the execution-time limit: 429 `0x80072321`; over the concurrency limit: 429 `0x80072326`; all with `Retry-After`. Unset limits do not apply. `executionTimeMsPer300s` is an alias of `executionMsPer300s`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `faults`                                                         | Simulated delays and failures of the Web API, off unless set. See [failures on request](#failures-on-request).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `tenantId`                                                       | Tenant in the authority. Defaults to a GUID derived from `uniqueName`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `organizationId`, `uniqueName`, `friendlyName`                   | Organization identity returned by `WhoAmI` and `RetrieveCurrentOrganization`. `uniqueName` defaults to `orgsim`, `friendlyName` to `Simulated environment`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `organizationUniqueName`, `environmentId`, `datacenterId`, `geo` | Facts `RetrieveCurrentOrganization` reports: `UniqueName` (defaults to `uniqueName`), `EnvironmentId` (`Default-<tenantId>`), `DatacenterId` (the empty GUID) and `Geo` (`NA`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `clusterCategory`                                                | Service cluster that feature-control settings and `RetrieveConnectorSettings` name: `dev`, `test`, `preprod`, `prod`, `gov`, `high`, `dod`, `mooncake`, `local`, `exp`, `prv`, `firstrelease`, `ex` or `rx`. Default `prod`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `version`                                                        | Four-part version reported by `RetrieveVersion` and the SOAP organization detail. Default `9.2.25041.00000`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `managedIdentity`                                                | `{ mode, resourceAliases? }`: `appservice` (default), `imds` or `arc`, and other URLs of this organization. See [managed identity](#managed-identity-and-federated-credentials).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `managedIdentities`                                              | `{ clientId, principalId?, resourceId?, displayName, roles }`; `roles` defaults to `Basic User`. Each becomes an application user.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `federatedIssuers`                                               | `{ issuer, jwks: { keys } }`, public keys only. They verify the RS256 client assertions of `applications[].federatedCredentials`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `auditing`                                                       | Sets `organization.isauditenabled`; the platform setting `IsAuditEnabled` wins over it. Tables and columns are audited by their own flags. Default `false`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `duplicateDetection`                                             | Sets `organization.isduplicatedetectionenabled`. Default `true`. See [duplicate detection](#duplicate-detection).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `tds`                                                            | `{ enabled, port }`. Default `{ enabled: true, port: 0 }`. Port `1433` or `5558` is opt-in. See [SQL endpoint](#sql-tds-endpoint).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `pluginTimeoutSeconds`                                           | Execution limit of a custom API's trusted handler ([custom API handlers](../../docs/project-extensions.md#custom-api-handlers)); past it the call fails with 400 `0x80040224` and its writes roll back. 1 to 3600, default `120` (the platform's 2-minute sandbox limit).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `asyncStartDelayMs`                                              | Delay before an asynchronous plug-in step or web hook job may start after its commit, 0 to 600000, default `1000`. See [asynchronous steps](dataverse-plugins.md#asynchronous-steps-and-system-jobs).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `readCache`                                                      | `true` keeps the answers of repeated record reads until something in the organization changes. Default `false`. See [repeated reads](#repeated-reads).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `readWorkers`                                                    | Threads that answer record reads beside the main thread, 0 to 8. Default `0`. Each one holds a copy of the organization in memory. See [reads on more than one thread](#reads-on-more-than-one-thread).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `requestLogSize`                                                 | How many finished requests of the listener are kept for the administration, 100 to 50000. Default `5000`. See [which requests an application repeats](#which-requests-an-application-repeats).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `maxUploadSessions`, `maxUploadBytes`                            | Memory bounds for in-flight uploads: open sessions (chunked `PATCH`, `Initialize*BlocksUpload`, SAS upload) and bytes held across them plus inline note and attachment SAS download copies. Idle sessions do not expire. At capacity, Mirage can evict the least recently used range or download session. Open block uploads keep their slots. A request that still exceeds a limit gets 400 naming the setting. Defaults `32` and `268435456` (256 MiB).                                                                                                                                                                                                                                                                                                                                                                                   |
| `currencyCode`, `currencySymbol`                                 | Base currency (`transactioncurrency` row). Defaults `USD` and `$`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `localeId`                                                       | Organization LCID (`organization.localeid` and `languagecode`). Default `1033`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `languagePacks`                                                  | LCIDs of the language packs installed beside the base language (`localeId`), for example `[1036]`. `ProvisionLanguage` accepts an installed language only, and `RetrieveInstalledLanguagePacks` and `RetrieveAvailableLanguages` list them after the base language. Default: none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `gitRemoteDirectory`                                             | Local Git working directory standing in for the source-control remote. No organization URL or remote credential belongs here.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `applications`                                                   | Application registrations `{ appId, displayName, ... }`. `roles` creates an application user with those roles (none by default).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `applications[].secretEnvironmentVariable`                       | Name of the environment variable holding the client secret. A `secret` or `clientSecret` key is refused.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `applications[].publicClient`, `redirectUris`, `allowedGrants`   | A public client may use only the authorization code, device code, refresh token and password grants. `redirectUris` are http(s) URLs. `allowedGrants` (`client_credentials`, `authorization_code`, `device_code`, `refresh_token`, `password`, `on_behalf_of`) limits the grants; default all.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `applications[].spaRedirectUris`                                 | Single-page application redirect URIs: http(s), no fragment or wildcard, public clients only. See [token behaviour](#token-behaviour).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `applications[].federatedCredentials`                            | `[{ issuer, subject, audiences }]`: trusts a client assertion from `issuer` with that `subject`. Exactly one audience; default `api://AzureADTokenExchange`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `users`                                                          | Interactive users `{ domainname, fullname, objectId?, roles? }`. `objectId` is the Entra object id (`azureactivedirectoryobjectid`); without it a deterministic id is derived from `domainname`. `roles` defaults to `Basic User`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `graphUsers`                                                     | Read-only Microsoft Graph lookups of `users` and tokens for the Graph resource. Default `false`. See [Graph user lookups](#graph-user-lookups).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `publicOrigins`                                                  | Names besides loopback under which your own gateway reaches this organization: exact origins such as `https://org.crm.example.com`. None by default. See [public names](#public-names-through-your-gateway).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `publicAuthority`                                                | The name under which users sign in for those origins, such as `https://login.microsoftonline.com`. Default: each public origin signs in under its own name.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `authorityFor`                                                   | `{ organizations, keysFile? }`: origins of organizations in other runtimes for which this authority also issues tokens. See [link runtimes by hand](#link-runtimes-by-hand).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `trustedAuthority`                                               | `{ issuers, keysUrl or keysFile }`: the authority of another runtime, whose tokens this organization takes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Secrets come only from named environment variables; Administration can also generate a secret and show it once. Set the
variable in the shell that starts Mirage, before the start (`export SIM_CLIENT_SECRET=…`, or `$env:SIM_CLIENT_SECRET = '…'`
in PowerShell), and give the client the same value. While it is not set and the application has no other credential, the
start output, `mirage status`, `mirage preflight` and `GET /_sim/api/diagnostics` warn with
`DATAVERSE_APPLICATION_SECRET_UNSET` and the name of the variable, and its token requests answer `AADSTS7000215`. Secrets
and user passwords are stored hashed, with private control-plane persistence selected by the
[simulation level](simulation-levels.md); dry run keeps control-plane changes in memory.

`mirage status` prints the organization URL as `dataverse api <origin>` and the token authority as `authority
<origin>/<tenantId>` (`links.dataverseApi` and `links.dataverseAuthority` with `--json`), and any [public names](#public-names-through-your-gateway)
(`links.dataversePublicOrigins`). `GET /_sim/api/dataverse`
returns the origin, the token authority and the TDS port, with the same shape on the Power Pages host and a standalone
runtime (see [endpoints](#endpoints)); the `serve --json` report carries the same values as `dataverse` on both hosts.

## Connect an SDK

Three values connect an SDK:

- **Org URL**: the `origin` from `GET /_sim/api/dataverse`, for example `http://127.0.0.1:53124`; with `tls: true`,
  `tlsOrigin`.
- **Authority**: `<origin>/<tenantId>`.
- **Scope**: `<origin>/.default`. A client that calls [an HTTP flow of the tenant](operations.md#who-can-trigger-an-http-flow)
  asks for `https://service.flow.microsoft.com//.default`.

Request a token with `client_credentials` (the secret goes in the form body, not the URL), then call `WhoAmI`. `ORIGIN` is
the org URL, `TENANT_ID` the tenant in the authority. In PowerShell, with the secret in `SIM_CLIENT_SECRET`:

```powershell
$ORIGIN = 'http://127.0.0.1:53124'
$TENANT_ID = '11111111-1111-1111-1111-111111111111'
$token = Invoke-RestMethod -Method Post "$ORIGIN/$TENANT_ID/oauth2/v2.0/token" -Body @{
  grant_type = 'client_credentials'
  client_id = '22222222-2222-2222-2222-222222222222'
  client_secret = $env:SIM_CLIENT_SECRET
  scope = "$ORIGIN/.default"
}
Invoke-RestMethod "$ORIGIN/api/data/v9.2/WhoAmI" -Headers @{ Authorization = "Bearer $($token.access_token)" }
```

In Bash, also Git Bash on Windows:

```sh
curl -s -X POST "$ORIGIN/$TENANT_ID/oauth2/v2.0/token" \
  -d grant_type=client_credentials \
  -d client_id=22222222-2222-2222-2222-222222222222 \
  -d client_secret="$SIM_CLIENT_SECRET" \
  -d scope="$ORIGIN/.default"

curl -s "$ORIGIN/api/data/v9.2/WhoAmI" -H "Authorization: Bearer $ACCESS_TOKEN"
```

Client notes:

- **MSAL** needs an https authority. It takes `https://login.microsoftonline.com` as it is through
  [your gateway](#public-names-through-your-gateway). Without one, set `tls: true`, use `<tlsOrigin>/<tenantId>` and disable instance discovery
  (`@azure/msal-node`: `knownAuthorities` with the tlsOrigin host; MSAL Python: `validate_authority=False` and
  `instance_discovery=False`; .NET: `WithInstanceDiscovery(false)`). Each organization has a certificate authority of its
  own with its own subject name, so a client can trust several. Trust the certificate (`trustCertificateFile`, or the PEM from
  `GET /_sim/api/dataverse/certificate` in dry run) with `NODE_EXTRA_CA_CERTS` or `REQUESTS_CA_BUNDLE`; .NET clients that read only the OS store need their own trust
  configuration. Microsoft's Python Dataverse SDK takes `tlsOrigin` as `base_url`.
- **`Microsoft.PowerPlatform.Dataverse.Client`** drops the port from the org URL. Start the application with
  `http_proxy=http://127.0.0.1:<port>`, where `<port>` is the Dataverse API's, and it reaches Mirage on any port. .NET
  then also sends the application's other `http://` requests there, except to hosts in `no_proxy`. .NET Framework
  ignores `http_proxy`: set `port: 80` for it, which must be free and on macOS and Linux needs administrator rights. Use
  the constructor that takes a token provider,
  `new ServiceClient(new Uri(origin), url => GetTokenAsync(), useUniqueInstance: true)`. `IOrganizationService` calls go
  to the [SOAP endpoint](#soap-organization-service). A program that Mirage starts can keep its connection string: see
  [ServiceClient with a connection string](#serviceclient-with-a-connection-string).
- **`Microsoft.CrmSdk.XrmTooling.CoreAssembly`** (`CrmServiceClient`, .NET Framework, used by XrmToolBox) lets Entra
  validate the authority of its own authentication types, so it cannot use the local authority. Set `port: 80`, register
  an `IOverrideAuthHookWrapper` in `CrmServiceClient.AuthOverrideHook` and construct
  `CrmServiceClient(new Uri(origin), true)`. Its SOAP responses deserialize with `Microsoft.Xrm.Sdk` 9.0.
- **Power Platform ToolBox** sends its tools' Web API requests itself and accepts only hosted organization URLs today;
  see [Power Platform ToolBox](power-platform-toolbox.md) for what Mirage answers and what the app must change.

```csharp
sealed class LocalToken : IOverrideAuthHookWrapper
{
    // RequestClientCredentialsToken is yours: post client credentials to the local token endpoint and return access_token.
    public string GetAuthToken(Uri connectedUri) => RequestClientCredentialsToken();
}

CrmServiceClient.AuthOverrideHook = new LocalToken();
var client = new CrmServiceClient(new Uri("http://127.0.0.1"), useUniqueInstance: true);
```

The hook is static, so it applies to the whole process; set it before constructing the client. `GetAuthToken` returns
the bare token, without `Bearer`.

`ExternalTokenManagement Authentication Requested but not configured correctly. 003` after a restart means the
application is unknown: the token request answered `AADSTS700016` and `GET /_sim/api/diagnostics` lists a
`DATAVERSE_API` diagnostic `dataverse token refused: unknown application` with the `clientId`, the `grant` and a
`hint`. In dry run, applications registered in `/_sim/` live only in memory; declare the application in
`dataverse.applications` or register it again. Any other refused token request is listed as `dataverse token refused` with
the `clientId`, the `grant` and the `error` code. Every failed request is listed the same way as
`dataverse request failed` with its `requestId`, `requestPath` (no query string), `status` and `reason` (the error message, which may quote a query's filter text); tokens and secrets are
never listed. A SOAP request that faults also has `operation` (the message), `table` and `errorCode`. Each failed item of an
`ExecuteMultiple` and each failed request of a `$batch` is an entry of its own, also where the batch answers 200: `itemIndex`
is its place, counted from 0 (the `RequestIndex`, or the place in `parts` of the
[request log](#which-requests-an-application-repeats)), and `operation` is its message, its function or action, or its HTTP
method. Of one batch the first 100 are listed, and one more entry counts the rest.

## ServiceClient with a connection string

A .NET program that calls `new ServiceClient("AuthType=ClientSecret;Url=...;ClientId=...;ClientSecret=...")` runs
unchanged when Mirage starts it. Set `serviceClient: true` on its
[companion service](data-packs.md#companion-services) and give it the local connection string:

```yaml
dataverse:
  enabled: true
  applications:
    - appId: 44444444-4444-4444-8444-444444444444
      displayName: Orders
      roles: ['System Administrator']
companionServices:
  - name: orders
    command: [dotnet, bin/Release/net10.0/Orders.dll]
    outbound: loopback-only
    serviceClient: true
    entraAuthority: local
    clientId: 44444444-4444-4444-8444-444444444444
    env:
      DATAVERSE: 'AuthType=ClientSecret;Url=${dataverseOrigin};ClientId=${clientId};ClientSecret=${clientSecret}'
```

It needs a .NET SDK 10 or later, but no `tls`, certificate, proxy, port 80 or administrator rights. An
[Azure Functions project](azure-functions.md#dataverse-connection-strings) works the same way.

Mirage adds a startup hook (`DOTNET_STARTUP_HOOKS`) that changes these HTTP calls of the process and of the .NET programs
it starts, and no others:

- MSAL accepts only an https authority. The 401 answer that names the authority says `https`, and calls to that address
  go to the local authority over http.
- MSAL asks `login.microsoftonline.com` whether it knows the authority. The local authority answers that question, so the
  call does not leave your machine, also without `outbound: loopback-only`.
- The client drops the port from its Web API calls. Calls to `/api/data/` and `/XRMServices/` on the default port of a
  loopback address go to the port of the Dataverse API.

Limits:

- Write the address as `${dataverseOrigin}` gives it. The client refuses `localhost` as an organization URL.
- .NET Framework, Native AOT and trimmed programs run no startup hooks. An HTTP handler with
  `ActivityHeadersPropagator = null` is not changed.
- With [`trustedAuthority`](#link-runtimes-by-hand) the authority must be listed with an http loopback address.
- The [SDK gate](#sdk-compatibility-checks) covers `AuthType=ClientSecret` with version 1.2.27 of the package.

If you start the program yourself, a connection string connects only with `tls: true`, a certificate that the operating
system trusts, and port 443 or a CONNECT proxy (`https_proxy`) that leads port 443 to Mirage. MSAL then also calls
`login.microsoftonline.com`; the connection works when that call is blocked, and the call leaves your machine when
nothing blocks it.

## Public names through your gateway

An application may insist on `https` addresses such as `https://org.crm.example.com`, and MSAL on
`https://login.microsoftonline.com`. List these names and send them to the listener through a gateway of your own that
ends TLS. Mirage still listens on loopback only.

```yaml
dataverse:
  port: 9001
  publicOrigins: [https://org.crm.example.com]
  publicAuthority: https://login.microsoftonline.com
```

The gateway needs one rule: forward the request with its original `Host` header. It rewrites no address and no body. For
Caddy, which keeps `Host` by default:

```text
{
	local_certs
}
org.crm.example.com, login.microsoftonline.com {
	reverse_proxy 127.0.0.1:9001
}
```

nginx replaces `Host` by default, so tell it to keep the header:

```text
server {
	listen 443 ssl;
	server_name org.crm.example.com login.microsoftonline.com;
	ssl_certificate /etc/nginx/tls/gateway.crt;
	ssl_certificate_key /etc/nginx/tls/gateway.key;
	location / {
		proxy_pass http://127.0.0.1:9001;
		proxy_set_header Host $http_host;
	}
}
```

A gateway in a container of Docker Desktop reaches the listener at `host.docker.internal:9001` instead of `127.0.0.1:9001`.

Without the original `Host`, a gateway in a container gets 403 for every request. A gateway on the computer itself, which
sends `127.0.0.1:9001`, turns every request into a loopback one: answers name loopback addresses, and the managed identity
endpoint gives a token to anyone who asks.

Point the names at the gateway only where the application runs, for example in its container or in the hosts file, and
trust the gateway's certificate authority there. While `login.microsoftonline.com` points at the gateway, no program on
that computer or in that container can sign in to Microsoft.

**Anyone who reaches the gateway can sign in as any user of the simulator**, because the sign-in page asks for no
password. Keep the gateway on your computer or on a private container network, and use invented data only.

- An entry is an exact origin: scheme, host and port, in lower case, `https` (or `http` on a loopback name). A wildcard, path,
  query, credentials or a default port such as `:443` is refused. A request is found by its `Host` header; the scheme
  comes from the entry. `X-Forwarded-*` headers have no effect. Every other name gets 403 as before.
- All addresses of an answer have the name that the request used: `@odata.context`, `@odata.id`, `@odata.nextLink`,
  `OData-EntityId`, `Location`, `$batch` parts, SOAP and discovery documents, file transfer addresses, and the issuer,
  audience and metadata of the authority. Loopback clients keep loopback addresses at the same time.
- A token is for one name. Only the pair `https://org.crmN.dynamics.com` and `https://org.api.crmN.dynamics.com` shares
  tokens, when both are listed, since they are two addresses of one environment. Entra puts the requested address into
  the audience, and an API accepts only its own. An `.api` address that is not listed is never named in an answer.
- With `publicAuthority`, that name serves the sign-in, token, key and instance discovery endpoints and nothing else. It
  issues tokens for the public origins and for the loopback addresses. An MSAL client needs no `knownAuthorities`
  setting for `https://login.microsoftonline.com/<tenantId>`.
- `https://graph.microsoft.com` in `publicOrigins` serves the [Graph user lookups](#graph-user-lookups) and nothing
  else. It needs `graphUsers: true`.
- A public name opens neither `/_sim/`, the apps or portal listeners nor the managed identity endpoints. The pages of a
  site have [their own setting](runtime-identity.md#public-names-of-a-site). The rules for
  other browser origins stay as they are. The global discovery host (`globaldisco`) is not a public name.
- `mirage status` prints the names as `public origins`, and `mirage preflight` lists them as `DATAVERSE_PUBLIC_ORIGINS`,
  `DATAVERSE_PUBLIC_AUTHORITY` and `DATAVERSE_PUBLIC_GRAPH`.

The rules follow Microsoft's documentation and were not recorded: "Access tokens in the Microsoft identity platform",
"Use OAuth authentication with Microsoft Dataverse" and "Custom authority aliases".

### Link runtimes by hand

Use [`tenants`](toolkit-integration.md#several-organizations-behind-one-authority) of a catalogue to run several
organizations behind one authority; it derives the settings below. Set them yourself only for runtimes in separate
project files. Both sides need the same `tenantId`, the same `applications`, and users with the same `objectId`.

The runtime that signs people in:

```yaml
dataverse:
  port: 9001
  tenantId: 11111111-1111-1111-1111-111111111111
  authorityFor:
    organizations: [http://127.0.0.1:9002]
```

The runtime that trusts it:

```yaml
dataverse:
  port: 9002
  tenantId: 11111111-1111-1111-1111-111111111111
  trustedAuthority:
    issuers: [http://127.0.0.1:9001]
    keysUrl: http://127.0.0.1:9001/11111111-1111-1111-1111-111111111111/discovery/v2.0/keys
```

- `organizations` and `issuers` list exact origins. List every address that a client uses, `localhost` and public names
  included.
- `keysUrl` is an `http` address on loopback. For runtimes that do not share a loopback, set the same `keysFile` on both
  sides: the authority writes its public keys there at each start. Only public keys are written. Whoever can write that
  file can sign tokens that the organization accepts, so give write access to the authority alone.
- The runtime that trusts another authority has no sign-in of its own: its sign-in and token endpoints answer 404 with
  the address of the authority. Its managed identities and staff previews still get tokens of its own.

## Token behaviour

Grants: `client_credentials` (client secret or certificate assertion), `authorization_code` with PKCE, `device_code`,
`password` (ROPC), on-behalf-of and `refresh_token` rotation. OpenID Connect discovery, JWKS and instance discovery are
served. Tokens, codes and refresh tokens live in memory, so they do not survive a restart.

- `expires_in` is 3599 for a 3600-second token. `client_info` is returned when requested.
- Certificate assertions accept RS256 and PS256 and match a registered certificate by `x5t` or `x5t#S256`. A reused
  `jti` is rejected as a replay.
- Federated assertions (RS256) match a `federatedCredentials` entry by issuer, subject and audience and verify against
  the issuer's keys in `federatedIssuers`.
- Public clients must send PKCE with `authorization_code`. This is stricter than Entra, which requires PKCE only for
  single-page application redirect URIs and recommends it for desktop clients: a desktop client that omits it signs in
  there but is refused here with AADSTS9002325. An authorization request to a `spaRedirectUris` URI must
  carry `code_challenge` with method `S256`, otherwise AADSTS9002325.
- A browser origin other than the listener's may redeem a code or refresh token only when it was issued to a single-page
  redirect URI of that application, the request comes from that URI's origin and carries no client credential. The
  answer then names that origin in `Access-Control-Allow-Origin` with `Vary: Origin`. Every other cross-origin
  redemption, and any client secret or assertion sent from a browser origin, is refused with AADSTS9002326. Device code,
  password and on-behalf-of requests are not affected by this rule.
- A refresh token lasts 90 days, and each refresh gives a new one with 90 days of its own. One that was issued to a
  single-page redirect URI lasts 24 hours from sign-in; rotation keeps that expiry.
- An authorization code is spent on any redemption attempt.
- A code redemption, refresh, password or on-behalf-of request gets a token for the resource it names: `scope` on the v2
  endpoint, `resource` on the v1 endpoint, which ignores `scope`. Known resources are the environment, the API
  (`<appId>` or `api://<appId>`) of a registered application, the flow service and, with `graphUsers`, Microsoft Graph.
  Another one answers 400 `invalid_scope` with AADSTS70011 (v1 `resource`: `invalid_resource`, AADSTS500011).
- A code redemption or refresh that names no resource keeps the one of the sign-in. A refresh token is not tied to a
  resource: after it is used for another one, it still keeps the sign-in's. A refresh that names several resources gets a
  token for the first one, as Entra documents. The device code token request takes no `scope`, so the device code
  request's resource stands.
- A user can sign in with only OpenID scopes (`openid`, `profile`, `email`, `offline_access`). The answer has an id token
  when `openid` is among them. Its access token is
  [for the UserInfo endpoint of Microsoft Graph](https://learn.microsoft.com/entra/identity-platform/scopes-oidc#openid-connect-scopes):
  treat it as opaque. The Web API answers 401 to it, and Mirage serves no UserInfo endpoint; its claims are not recorded.
  With `offline_access`, redeem the refresh token with `scope=<origin>/user_impersonation` for a Dataverse token.
- `scp` lists the permissions named for the token's resource. For `.default` alone it is `user_impersonation`
  (Graph: `User.Read`); Mirage keeps no consent list. An id token needs `openid` in the request (for a code: in the
  sign-in or the redemption).
- A refresh answers a new refresh token and does not revoke the presented one, as Entra documents. The old one stays
  valid until its own expiry (24 hours from sign-in for a single-page one), so simultaneous requests with it succeed. A
  sign-in keeps its newest 20 refresh tokens, the one in use among them, and the listener keeps 1000 in all; an older one
  answers `invalid_grant`.
- An authorization request may name scopes of several known resources, as MSAL's `extraScopesToConsent` does. Its code
  is redeemed for the first one, or for the one the token request names. An unknown one is refused.
- The v1 authorization request names its resource with `resource` and then ignores `scope` for it. A v1 code redemption
  that also sends `resource` must send the same one. Such a sign-in gets an id token without `openid`.
- Interactive users sign in through a local picker at `/<tenantId>/oauth2/v2.0/authorize` and device sign-in through
  `/common/oauth2/deviceauth`. The pickers list only enabled interactive users with an Entra object id (never SYSTEM or
  application users). A POST to either page from another origin, or `Origin: null`, answers 403 and issues nothing;
  requests with neither `Origin` nor `Sec-Fetch-Site` (SDKs, scripts) are unaffected. The pages send no CORS headers and
  cannot be framed.
- The `password` grant needs a password set through the admin API; a user without one is refused.

## Users, roles and privileges

On start the simulator seeds the security tables:

| Seeded item                               | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organization`, `businessunit`            | One organization row and its root business unit.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `systemuser`                              | `SYSTEM` (non-interactive) and each configured user.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `role`                                    | `System Administrator`, `System Customizer`, `Basic User`, and every security role of the Solution sources with its Solution id.                                                                                                                                                                                                                                                                                                                        |
| `roletemplate`                            | One read-only template per built-in role. From `roles`, use `$expand=roletemplateid`. From `roletemplates`, use `$expand=role_template_roles`.                                                                                                                                                                                                                                                                                                          |
| `privilege`, `roleprivileges`             | System Administrator: Global on every table and every miscellaneous privilege. System Customizer: the same, but Basic on `account`, `contact` and the activity tables, and without `prvBypassCustomPlugins`, `prvBypassCustomBusinessLogic`, `prvBulkDelete` and the step secure configuration and service endpoint tables. Basic User: Basic on user-owned tables and Global Read on organization-owned tables; nothing on tables created at run time. |
| `fieldsecurityprofile`, `fieldpermission` | The System Administrator profile and every Solution field security profile with its permissions.                                                                                                                                                                                                                                                                                                                                                        |
| `transactioncurrency`                     | The base currency from `currencyCode` and `currencySymbol`.                                                                                                                                                                                                                                                                                                                                                                                             |
| `teamtemplate`                            | Access-team templates.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `principalobjectaccess`                   | Empty. Sharing writes one row per record and principal. No role holds a privilege on it, so a Web API read answers 403 `0x80040220`; use the sharing messages instead.                                                                                                                                                                                                                                                                                  |

Application users come from `applications` or `POST /_sim/api/dataverse/applications`; interactive users from `users` or
`POST /_sim/api/dataverse/users`. Roles are ordinary `systemuserroles` rows; a configured or administered user names a
Solution role by its name. Profiles are assigned through `systemuserprofiles` and `teamprofiles`.

**Solution roles and profiles.** Roles are read from `Roles/*.xml`, `<Roles>` and the YAML layout's `roles/*.yml`
(privilege names with depths `Basic`, `Local`, `Deep`, `Global`); field security profiles from `<FieldSecurityProfiles>`
and `fieldsecurityprofiles/*.yml` (`canread`, `cancreate`, `canupdate`, `canreadunmasked`). A later Solution layer
replaces a role's privileges and a profile's permissions. The `description` of both and the `isinherited` of a role are read
too, as an attribute or an element; a role that states no `isinherited` gets the default, 1. A privilege the organization does not have is not granted and
is reported as `SOLUTION_ROLE_PRIVILEGE_UNKNOWN` in `state.dataverse.securityDiagnostics`. A role or profile is known by its
id, and by its name only where a file states no id. Two of one name with different ids stay two and are reported there as
`SOLUTION_SECURITY_NAME_CONFLICT`. Give them different names, or the same id if they are one.

A file can list a privilege or a permission more than once. The same one again adds nothing: two permission IDs for one column
with equal rights are stored once, with the first ID. A privilege at two depths, a permission ID with two columns or two sets
of rights, or two permission IDs with different rights for one column is refused with 409 `SecuritySeedIdentityConflict`,
which names what to correct in the file. This also holds for a role or profile that you changed. On a site with enhanced
authorization a start refuses table permissions in the same way when they give a generated role one privilege at two depths.

A role or profile that you changed (`AddPrivilegesRole`, `ReplacePrivilegesRole`, `RemovePrivilegeRole`, profile edits,
another name, description or `isinherited`) is treated differently by a start and by an import:

- **At a start or a reload of a Solution source** it stays as a whole. This is a rule of Mirage: Dataverse has no sources.
  One that you did not change takes from the source only the parts that the source changed since the last start: the
  privileges or permissions, the name, the description, `isinherited`, or a column of a masking rule. So what
  `ImportSolution` wrote over a source stays after a restart, until the source itself changes that part. When you undo
  your change, the next start or reload brings what the source changed in the meantime.
- **`ImportSolution` of an unmanaged role** takes back what its ZIP names: the privileges with their depths, the name and
  a description. `isinherited`, and a description that the ZIP does not hold, stay as you changed them.
  `OverwriteUnmanagedCustomizations` makes no difference. This is recorded, except for the name, which was not tried.
- **`ImportSolution` of a managed role over an unmanaged one** does the same. This is recorded.
- **`ImportSolution` of a profile or a masking rule, or of a managed role that a managed solution already has**, leaves
  the changed one as it is. How Dataverse does this is not recorded.

A role or profile that you delete comes back with its privileges or permissions at the next start, when a Solution source
has it, and with the next import. A role from a ZIP then has `isinherited` 1.

`prvCreateSharePointData`, `prvReadSharePointData` and `prvWriteSharePointData` are privileges without a table: no request
in Mirage needs one of them. `ReplacePrivilegesRole` keeps them and `prvReadSharePointDocument` on a role, as recorded;
`RemovePrivilegeRole` takes them out. System Customizer holds them here as every other privilege without a table; that is
not recorded.

Each new role has nine Global privileges, as recorded: these four, and read on plug-in assemblies, plug-in types, SDK
messages, steps and step images. It makes no difference whether a request, a plug-in or `CreateRoleWithPrivilegeCheckerRun`
creates the role; only the request is recorded. `ImportSolution` puts the four for SharePoint into every role of its ZIP.
An export lists them as every other privilege.

A start is no import: a role of a Solution source has the privileges of its file and no others. Import the role, or grant
the four yourself, where a test needs them.

`prvReadSharePointDocument` opens the table `sharepointdocument`, but no document by itself. The caller also needs read
access to the record and to its `sharepointdocumentlocation`. Without SharePoint there are no documents to read.

Roles and profiles share one layer table: a managed import pushes a layer, and the next managed import replaces it.
Uninstalling a managed solution
restores the layer below; uninstalling the last solution that carries a role or profile removes it with its privileges
or field permissions and its user and team associations. Masking rules and their links share this layer table
([masking rules of a Solution](#security-messages-and-field-security)).

**A role in a managed and in an unmanaged solution** follows the last import, in both orders. `ismanaged` becomes true
with the managed import and stays true. Deleting or uninstalling the managed solution then deletes the role, although the
unmanaged solution still has it; that solution stays without the role. This is recorded for a role. For a column security
profile only the order unmanaged first, then managed is recorded. The other order and masking rules follow the same rule
in Mirage.

The roles and profiles of a Solution are in its `solutioncomponents` and in those of `Default`, from a source at each
start and from `ImportSolution`. `RemoveSolutionComponent` takes one out of the Solution and its export, also after a restart; the role
or profile itself stays. One that the source no longer has leaves the Solution at the next start. Masking rules get no
row yet.

`ExportSolution` writes the present names, descriptions, privileges and permissions and leaves out deleted roles and
profiles. A role has the recorded layout, with its privileges sorted by name and a `<Description>` only where it has one. All of them are in `customizations.xml`, also the ones that the source has in files of their own
(`Roles/*.xml`, `roles/*.yml`, `fieldsecurityprofiles/*.yml`). Where Dataverse writes the description of a profile is not
recorded: Mirage writes it where the source has it, or else as the attribute `description`. Spaces around a description
stay in the export and in the import (recorded for roles; profiles follow). A create or
update that names an unmanaged solution in `MSCRM.SolutionUniqueName` adds the role or profile to it, as do
`AddPrivilegesRole`, `RemovePrivilegeRole` and `ReplacePrivilegesRole` with that header, and `AddSolutionComponent` with
type 20 (role) or 70 (profile). A privilege with a record filter is not written: how Dataverse exports it is not
recorded, and without its filter it would give more access.

> **An export never holds `isinherited`.** This is recorded for a hosted environment. A new role from the ZIP has the
> default 1, so a role with team privileges only (0) then also gives its members access to their own rows. Set
> `isinherited` to 0 again after the import. Mirage reports such a role with the finding
> `SOLUTION_ROLE_INHERITANCE_NOT_EXPORTED`. A source that states `isinherited`, as an earlier Mirage export can, is
> still read.

**Caller resolution.** A delegated token (`idtyp` `user` or an `scp` claim: authorization code, device code, password,
on-behalf-of and refresh grants) resolves the user whose `azureactivedirectoryobjectid` is the token's `oid`, never the
client application's user. When that user no longer exists, the Web API answers 401 `0x80072560` ("The user is not a
member of the organization.") and TDS refuses the login. An application token (client credentials, managed identity)
resolves the application user of its `appid`.

**Ownership and audit columns.** Creation stamps `createdby` and `modifiedby`. An update preserves the creator and
stamps the modifier. Impersonated writes also record the corresponding on-behalf-of user. User-owned tables receive `ownerid`, `owninguser` or `owningteam`, and
`owningbusinessunit` on create and on an `ownerid@odata.bind` reassignment. These columns are written whether or not the
export declares them, so depth checks always have an owner and a business unit. `statecode` and `statuscode` take their
defaults on create.

On tables that declare `overriddencreatedon`, use that column to import a historical creation time. The Web API
sets `createdon` to the supplied instant and records the import time in `overriddencreatedon` and `modifiedon`.
A future instant returns 400 `0x80040239`. A later update preserves both creation timestamps. On a table with a
create-only `importsequencenumber`, PATCH ignores that field and applies the other valid changes.

`timezoneruleversionnumber` is the rule version of the time zone of the user who writes the row (`usersettings.timezonecode`;
UTC for a user without settings, as an application user is). It is null until a write fills a date column of the table
itself, of any behaviour; `createdon` and `modifiedon` do not count. It stays when the dates are emptied, and a value that
the client sends is kept. Rows are recorded on 2027-01-01 for UTC (4) and Chisinau (0). The 88 time zones whose rules all
have the same version get that version, read from `timezonerules` on the same day. For the other 53, such as Samoa, the
version that a row gets is not recorded: it gets the version of UTC here, which can differ from the one that Dataverse
stores. A row that the portal or a data pack wrote with a date has no stored version and reads as the one of UTC.

**Depth.** A user-owned row is evaluated against its owner's business unit; a user-owned row without an owner is visible
only at Global depth.

| Depth  | Rows the caller can access                                      |
| ------ | --------------------------------------------------------------- |
| Basic  | Rows the caller owns, or owned by a team the caller belongs to. |
| Local  | The rows of Basic, and rows in the caller's business unit.      |
| Deep   | The rows of Local, and rows in the child business units.        |
| Global | All rows in the organization.                                   |

A row that the caller or one of its teams owns is accessible at every depth, whatever business unit it belongs to. One
exception is recorded: a list read with a Local role leaves out the caller's own rows that still have the unit the caller
left (see the next paragraph), while a read by id returns them. Deep is treated alike.

**Moving a user to another business unit.** `SetBusinessSystemUser` takes away every role assigned to the user directly
and replaces the default team of the old unit by that of the new one, where the store has these teams (`isdefault` true;
Mirage creates one for the root unit only). Other teams stay. Assign a role of the new unit afterwards: a role of another
unit is refused with 400 `0x80041409`, unless `EnableOwnershipAcrossBusinessUnits` is true in the organization's
`orgdborgsettings`. A role created in the root unit has no copy in the units below it, so create the role in the user's
unit. With `DoNotMoveAllRecords` true the rows of the user keep the old unit until a system job (`operationtype` 95,
"Update business unit for all records to Owner Business Unit") sets the new one. The job changes `versionnumber` and not
`modifiedon`, and runs for a user without a role too. A job that a stop interrupted runs after the restart. The platform took 6 to 30 seconds for it; Mirage runs it right after
the answer. To see the state in between, start the [organization](standalone-organization.md) with a manual `scheduler`
(`createScheduler({ manual: true })`) and call `runDue()` when the job should run. An ordinary update of
`businessunitid` starts the same job and leaves the roles. With `EnableOwnershipAcrossBusinessUnits` true and
`AlwaysMoveRecordToOwnerBusinessUnit` false the job does not run.

A role that a team holds covers rows by its depth and the business unit **of the team**, not that of the member (recorded
2026-12-23, two runs, for Read in lists, for single rows and in `RetrievePrincipalAccess`):

| Depth  | `isinherited` 1 (Direct User access level and Team privileges, the default) | `isinherited` 0 (Team privileges only) |
| ------ | --------------------------------------------------------------------------- | -------------------------------------- |
| Basic  | The rows of the team and the member's own rows                              | The rows of the team                   |
| Local  | Every row of the team's unit, rows of users included                        | The same                               |
| Deep   | Every row of that unit and the units below it                               | The same                               |
| Global | Every row                                                                   | The same                               |

A member in another unit therefore does not read its own row through a Local or Deep role of the team. This is recorded for a
member of one team. The rows of the member's other teams are not recorded: the role does not reach them at Basic, only a role
of that other team or of the user does. The other rights were not recorded at
Local and Deep, because the role gave Read only; they follow the same rule. `RetrieveUserPrivileges` reports the grants of the first kind as Basic and leaves out those of the second at every
depth. The four `RetrieveUserPrivilegeBy...` and `RetrieveUserSetOfPrivilegesBy...` functions list both; with
`ExcludeTeamBasic=true` they list the first kind and the Global grants of the second. `RetrieveUsersPrivilegesThroughTeams`
and `RetrieveTeamPrivileges` list both.

**Create and assign.** A create is tested against the owner of the new row: the named one, or the caller without one. A
member of a team whose role gives Basic team privileges only creates rows owned by that team and must name it in `ownerid`; a
create without an owner is refused and stores nothing. It is the same for upsert, bulk and batch requests, nested rows,
SOAP, the service of a plug-in, portal writes under enhanced authorization, the rows of a data import, notes uploaded in
blocks, `Book` and an email sent from a template.

Naming an owner in the Dataverse API needs neither Append on the table nor AppendTo on the user or team. A new row needs
Create alone for it. On an existing row a change of the owner needs Assign, and naming the present owner needs nothing more.
Every other lookup needs AppendTo on the table it points to and Append on the written table; without either the refusal
names AppendTo. The service of a plug-in that runs as a user asks for both as well. A `Restore` whose Target names an owner
needs Assign on the table and AppendTo on the user or team.

A synchronous step on Create may set `ownerid` in its Target. The owner is checked after the PreValidation steps and once
more in the operation, after the PreOperation steps, each time against the calling user. So a PreValidation step can
correct an owner that the caller may not name, and a PreOperation step cannot.

An assignment needs Assign and Write on the row; SOAP `Assign` also needs Read and names it first. The caller may lose the
row by it. On the platform such an assignment fails with 403 `0x80048306` (ReadAccess) and is rolled back when a custom
synchronous step runs on the Update, because the image retrieval for the steps reads the row as the caller. Mirage takes
images from the stored row without such a read, so there the assignment passes.

The new owner has to read the table, whoever writes. The refusal names the owner, and the caller only after
`context.Caller=`:

| Owner                                   | Web API          | SOAP code     |
| --------------------------------------- | ---------------- | ------------- |
| user without Read on the table          | 403 `0x80040299` | `-2147220839` |
| team with roles, none of them with Read | 403 `0x80040299` | `-2147220839` |
| team without a role                     | 400 `0x80042f0a` | `-2147209462` |

For a new row the text starts with "Read Privilege Check For Owner failed with exception:" and names the business unit of the
owner. An owner who is the caller itself, an unchanged owner and portal writes are not checked.

A refused row answers 403 `0x80048306` with the platform's text: the user, the missing right, the record id (an empty GUID
for a create), the level to assign, the table's display name and a link to the record. The level is `BusinessUnitLevel` for a
row of the user's own unit and `ParentBusinesUnitLevel` (the platform's spelling) for a row of another one. Of the JSON after `More details:` only the members that
Mirage has a value for are given.

**Manager hierarchy.** Set `ishierarchicalsecuritymodelenabled` to true on the organization row to turn it on, and
`maxdepthforhierarchicalsecuritymodel` for the number of levels (3 without a value). A manager
(`systemuser.parentsystemuserid`) with at least Basic Read on the table reaches the rows that a direct report owns for
Read, Write, Append and AppendTo; reports further down give Read only. The hierarchy widens the rows of a privilege and
gives none: a manager without
Write on the table updates nothing, and a role of team privileges only does not count. The report must be in the
manager's business unit or below it. The position hierarchy is not simulated: with `usepositionhierarchy` true neither
model applies. Tables excluded from hierarchy security are not simulated either.

The manager hierarchy is built from the Microsoft documentation and is not recorded. The documentation also gives a manager
the rows that a team of the report owns, and the rows shared with the report or its teams. Mirage refuses these rows until a
recording confirms them, and says so once with the finding `MANAGER_HIERARCHY_OWN_ROWS_ONLY`. If a test needs such a row,
share it with the manager.

**Sharing** adds to depth: a row shared with the caller or one of its teams is accessible for the rights in the share's
mask, but the table privilege is still required. `GrantAccess` and `ModifyAccess` take
`{ Target, PrincipalAccess: { AccessMask, Principal } }` (`GrantAccess` ORs the mask into an existing share,
`ModifyAccess` replaces it); `RevokeAccess` takes `{ Target, Revokee }`. Entity parameters look like
`{ "widgetid": "<guid>", "@odata.type": "Microsoft.Dynamics.CRM.widget" }`, and `AccessMask` is a list such as
`ReadAccess, WriteAccess`. The caller needs Share on the target. Only `systemuser` and `team` principals are supported;
an `organization` principal answers 400 `0x80040203` ("Invalid argument."). `RetrievePrincipalAccess` reports shared and
role rights on that row together (`CreateAccess` included, so `None` for a row out of reach), needs Read on the row from the
caller, and takes the target as a reference, not an entity:
`systemusers(<id>)/Microsoft.Dynamics.CRM.RetrievePrincipalAccess(Target=@t)?@t={"@odata.id":"widgets(<guid>)"}`.
An empty record id answers 400 `0x80040203` ("objectId=Guid.Empty for entity=widget"), an unknown one 404 `0x80040217`.
Cascading shares are described under [cascade](dataverse-contract-modules.md#cascade).

## Graph user lookups

`dataverse.graphUsers: true` adds a small Microsoft Graph fixture to the listener, for an application that looks people
up in the directory. It reads the `dataverse.users` list and nothing else. It is off by default and follows Microsoft's
documentation; nothing was recorded from Microsoft Graph.

```yaml
dataverse:
  graphUsers: true
  users:
    - domainname: alice@contoso.com
      fullname: Alice Example
```

Each request needs a bearer token of this authority with the audience `https://graph.microsoft.com`. Ask for it as from
Entra, for example with the scope `https://graph.microsoft.com/.default` or `User.Read`: the authorization request, code,
refresh token, client credentials, on-behalf-of, password, device code and managed identity paths issue it. A Graph token
does not open the Web API, and a Dataverse token does not open Graph. Permissions are not checked.

| Request                                     | Answer                                                                         |
| ------------------------------------------- | ------------------------------------------------------------------------------ |
| `GET /v1.0/users/{id \| userPrincipalName}` | One user, or 404 `Request_ResourceNotFound`. Takes `$select`.                  |
| `GET /v1.0/me`                              | The signed-in user. An application token answers 400.                          |
| `GET /v1.0/users`                           | The users. Takes `$filter`, `$select`, `$top` (100, at most 999) and `$count`. |

- A user has `id` (the `objectId`), `userPrincipalName` and `mail` (both the `domainname`), `displayName` (the
  `fullname`), `givenName` (its first word) and `surname` (the rest). `jobTitle`, `mobilePhone`, `officeLocation` and
  `preferredLanguage` are `null` and `businessPhones` is empty.
- `$filter` takes `eq` and `startswith` on `mail`, `userPrincipalName`, `displayName`, `givenName`, `surname` and `id`
  (`eq` only), joined by `or`. Letter case is ignored. Write a quote inside a text twice.
- `$count=true` adds `@odata.count` only with the header `ConsistencyLevel: eventual`. A longer list has an
  `@odata.nextLink`.
- Everything else is a Graph error that says this simulator does not have it: another path, `/beta`, a write, another
  query option or property (501 `notImplemented`) and another filter (400 `Request_UnsupportedQuery`).

To reach the fixture, set the base URL of your Graph client to the listener, such as `http://127.0.0.1:<port>/v1.0` (or
the `https` origin with `tls: true`, whose CA certificate the application must trust). Keep the Graph scope: the token's
audience stays `https://graph.microsoft.com`. Some Graph SDKs send a token only to the hosts they know, so add this one.
For an application that can only call `graph.microsoft.com`, list `https://graph.microsoft.com` in
[`publicOrigins`](#public-names-through-your-gateway) and send that name to the listener.

## Changing limits while Mirage runs

`PATCH /_sim/api/dataverse/environment` sets `requestsPer300s`, `executionMsPer300s` and `concurrentRequests`; `null`
turns one off. So do the fields of Environment settings in the administration. A change applies to the next request; a
value set this way is kept with the state and replaces the one of the settings. Requests already made within the window
count. The 300-second windows use real elapsed time, even when simulated time is frozen or shifted. When you
lower a limit, `Retry-After` allows enough earlier requests to expire for both the request count and execution
time budgets. The same route sets [`faults`](#failures-on-request).

## Failures on request

`dataverse.faults` makes the Web API listener slow or failing, so that an app's loading states, timeouts, retries and
circuit breaker can be tested. It is a list of at most 50 rules, off unless set. The rules simulate failures locally.
For example, the first rule below throttles the first two reads of accounts. The third read and reads of contacts
are unaffected.

```yaml
dataverse:
  faults:
    - { table: account, operation: read, answer: 429, retryAfter: 5, times: 2 }
    - { table: task, operation: read, delayMs: [500, 1500] }
    - { operation: createMultiple, answer: 503, retryAfter: 5, times: 2 }
    - { operation: batch, share: 0.2, seed: 7, answer: drop }
```

A rule needs `delayMs`, `answer` or both. The other keys narrow it; a key that is left out matches every request.

| Key          | Meaning                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `table`      | Logical name or entity set name of the table the URL starts with. `$expand`, navigation and FetchXML joins are not followed.                     |
| `operation`  | `read` (every `GET`), `create`, `update`, `delete`, `action`, `batch`, `createMultiple`, `updateMultiple`, `upsertMultiple` or `deleteMultiple`. |
| `method`     | `GET` (with `HEAD`), `POST`, `PATCH`, `PUT` or `DELETE`.                                                                                         |
| `path`       | Start of the URL path, such as `/api/data/v9.2/WhoAmI`. Letter case is ignored.                                                                  |
| `share`      | Part of the matching requests the rule acts on, 0 to 1. Default 1.                                                                               |
| `seed`       | Whole number that picks which requests `share` and a delay range take. Default 0.                                                                |
| `times`      | How often the rule acts. After that it matches nothing.                                                                                          |
| `delayMs`    | Milliseconds to wait, up to 300000, or `[lowest, highest]`. Real time: a fixed or stepped simulated clock does not change it.                    |
| `answer`     | `503`, `500`, `429`, `timeout` or `drop`.                                                                                                        |
| `retryAfter` | Seconds in `Retry-After` (0 to 86400). A 429 defaults to 1 second. A 503 omits this header unless set.                                           |

- Every request has one operation: `create` does not include `createMultiple`, and `action` does not include the bulk
  messages. A `PATCH` that upserts is `update`. A `$ref` write or a `DELETE` of one column is `update`.
- The first rule that matches a request decides it. With `share` below 1, a request that the rule leaves alone is served;
  later rules are not tried.
- A `$batch` is one request, `batch`. Its parts are not examined, so a rule with `table` or another `operation` never
  takes a batch or a part of it.
- Which requests `share` takes depends only on the seed and the position among the rule's matching requests. Requests are
  counted in the order the listener receives them: with parallel requests, the same positions fail, but which request
  holds a position can differ. The counters start again when the list changes or is set again, and at a restart.
- `delayMs` comes first, then `answer`. A delayed request is then served as usual. If the client goes away during the
  delay, the request is not run.
- A failed request is decided before the sign-in check, the service protection limits and the handler: it reads nothing,
  changes no row, runs no plug-in and does not count against a limit. A delay is not counted as execution time and holds
  no concurrency slot.
- `timeout` keeps the connection open until the client gives up, at most 300 seconds, then closes it. `drop` closes it at
  once. A stopping runtime closes both. Some clients repeat a request by themselves after a closed connection; Mirage
  counts that as another request.
- `503`, `500` and `429` use the Web API error shape, `{ "error": { "code", "message" } }`, and name the rule in the
  message. A `429` uses the request count code `0x80072322` independently of `serviceProtection`.
  Microsoft Learn lists
  [503 as "the web API service isn't available"](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/webapi/compose-http-requests-handle-errors#identify-status-codes)
  and documents `Retry-After` for
  [429](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/api-limits#retry-operations). The empty code
  and the message of the 503, its `Retry-After`, and the code `0x80040216` of the 500 are local choices.
- Only `/api/data/` requests of an organization are affected: not the names of the public authority and of Graph, not the token endpoint, discovery, SOAP, the SQL endpoint, CORS preflights,
  the administration or the in-process `Xrm.WebApi` of model-driven apps.

A response that a rule delayed or answered has the header `x-sim-fault` with the rule's number. While rules are in force,
the status (`dataverse.faults`, with `matched` and `applied` per rule) and the finding `DATAVERSE_FAULTS_ACTIVE` name
them. Change or clear them without a restart:

```http
PATCH /_sim/api/dataverse/environment
X-Sim-CSRF: <token>
Content-Type: application/json

{ "faults": [{ "answer": 503, "share": 0.5 }] }
```

`{ "faults": [] }` or `null` turns them off. The list set here is kept with the state and replaces the one of the
settings.

## Request handling

### Validation

- Decimal and Money request values: `Content-Type: application/json; IEEE754Compatible=true` selects JSON strings;
  otherwise JSON numbers. Each `$batch` part uses its own `Content-Type`. Strings are parsed as invariant Decimal
  (96-bit coefficient, at most 28 fractional digits) before column precision and range checks. Responses always write
  Decimal, Money and Int64 as JSON numbers, exactly: `12345678.1234567891`, `922337203685477.5807` and
  `9223372036854775807` round-trip, also in `$batch`.
- Column range: a number outside the column's `MinValue` and `MaxValue` answers 400 `0x80044330` (`0x8004432f` for a
  whole number), also for a column made or changed through the metadata API, whose `MaxLength` and `Precision` apply
  the same way. A bound the definition leaves out is that of the type: -100000000000 to 100000000000 for a float and a
  decimal, and the whole units -922337203685477 to 922337203685477 for a currency.
- An unknown payload property, or an undeclared navigation binding, answers 400 `0x80048d19` ("Invalid property"). The
  binding rules are in [navigation binding](dataverse-parity.md#navigation-binding).
- An unknown property in `$select`, `$filter`, `$orderby` or `$expand` answers 400 `0x80060888` ("Could not find a
  property named ..."). The portal `/_api/` has its own codes; see [Dataverse queries](dataverse-parity.md).
- Selecting a declared write-only OData column returns 400 `0x80041a08`. The response names the column and omits
  its value. For service endpoint credentials, select the corresponding presence flag, such as `isauthvalueset`.
  Grouped results and aggregates do not add these flags automatically.
- Entity sets match case-sensitively by set name; a logical name or another casing answers 404 `0x80060888`
  ("Resource not found for the segment ...").
- On an entity set, `$skip` and `$format` return 400 `0x80060888` and `$search=probe` returns 501 `0x8006088a`.
  On a single property, `$format=json` requests minimal JSON, overriding `Accept`. For `$metadata`, request XML.
  Asking for JSON there returns 415.
- URLs up to 32,768 characters are accepted; a longer one answers the listener's 414 page. A path
  segment over 260 characters answers 400 "Bad Request - Invalid URL". Request bodies are limited to 128 MB (413 `0x8004418a`).
- `$filter` nests parentheses, lambdas and function calls up to 100 levels.
- Path characters are refused where the hosting web server refuses them, before the sign-in check: an escaped control
  character answers the listener's 400 page, `+` or a second percent escape (`%2541`) the 404 page, and an escaped `&` or
  `?` the 400 "Runtime Error" page. An escaped slash or a backslash separates segments, also inside a quoted key; send
  such a function parameter through an alias and find such a key value with `$filter`.
- A segment the service does not know answers with the OData library's wording for its place in the path. Empty segments
  and spaces at the end of the path are ignored.
- A key that finds no row answers 404 `0x80060891` for an alternate key and `0x80040217` for the row's id.
- A `$filter` value with a character XML cannot hold answers 500 `0x0`.
- A malformed `Prefer` header (an unterminated quoted string, or `\` outside quotes) answers 400
  with `Message` and `ErrorCode` (`0x80097303`). Omit `odata.maxpagesize` when you have no size to request.
  On an authenticated collection read, `Prefer: odata.maxpagesize=` returns an empty 500 response. A value such
  as `1.5` returns 405 `0x80060888`. Use a 32-bit integer.

### Headers

- `Preference-Applied` echoes only applied preferences: `return=representation`, `odata.include-annotations`,
  `odata.maxpagesize` (paged responses) and `odata.track-changes` (tracked collections). `odata.continue-on-error` and
  `respond-async` are never echoed.
- `Prefer: respond-async` applies to custom API calls only (202 with a `Location` status monitor, see
  [async operations](#async-operations)); elsewhere it is accepted and ignored.
- `MSCRM.BypassCustomPluginExecution` needs `prvBypassCustomPlugins`; `MSCRM.BypassBusinessLogicExecution` and
  `MSCRM.BypassBusinessLogicExecutionStepIds` need `prvBypassCustomBusinessLogic`. Both privileges are System
  Administrator only. See [bypass](dataverse-plugins.md#bypass-and-business-logic-ownership).
- `MSCRM.SuppressDuplicateDetection: false` turns the duplicate check on. `MSCRM.SolutionUniqueName` adds
  the component that a request writes to that solution, see
  [components of a request](#components-that-a-request-adds). `MSCRM.MergeLabels: true` keeps the label languages a
  metadata write does not name; without it the write replaces them. `Consistency` is accepted as a no-op.
- An update or upsert by key repeats the key text of the request in `Location` and `OData-EntityId`, also when the row now
  holds another key value.
- A 200 JSON response uses Brotli for `Accept-Encoding: gzip, deflate, br`. If both `br` and `gzip` have weights
  below 1, the last one listed wins. Errors and `application/octet-stream` downloads stay uncompressed.
- When tracing is enabled, Mirage records `x-ms-client-request-id` as `clientRequestId` on the HTTP span.
  The response omits that header. Save `x-ms-service-request-id` when present. It can differ from `REQ_ID`,
  and early failures can omit `REQ_ID` and `x-ms-dop-hint`.
  Authenticated responses carry `x-ms-ratelimit-burst-remaining-xrm-requests` and
  `x-ms-ratelimit-time-remaining-xrm-requests` only while the matching `serviceProtection` limit is set.

### Impersonation

`CallerObjectId` and `MSCRMCallerID`, and `CallerId` in SOAP, require `prvActOnBehalfOfAnotherUser` (403 `0x8004a110` without
it). The user a portal with enhanced authorization maps a visitor to has no licence: only an application user whose own role
holds `prvPortalApplication` as well may act as it, and anyone else gets 403 `0x8004d24b`, a person with System Administrator
included. System Administrator holds the privilege, System Customizer and Basic User do not, so give an application a small
role with both privileges instead of an administrator role. A disabled
target answers 400 `0x80040225`, as `RetrievePrincipalAccess` does for a disabled user; an unknown `MSCRMCallerID` answers 404 `0x80040217` in the legacy `_error` body
(`Code`, `Description`, `ErrorCode`, ...), not the envelope. Metadata writes and metadata messages (table, column,
relationship, option set and key definitions, publish, solution import, export and component messages) check the
privilege against the intersection of the caller's and the impersonated user's privileges: an administrator
impersonating a user without it gets 403 `0x80040220` naming the impersonated principal. A row needs both users as
well, each by a privilege or by a share with that user or one of its teams: a row shared with only one of them is not
reachable unless the other reaches it by a privilege. All of this is the same over SOAP. A message that only administrators
may send needs that role on both sides. A secured column needs a profile, a share or that role on both sides. Neither was
recorded.

### Creating related rows

When you create a parent with nested rows, assign explicit IDs to rows you want to reference in the same
request. A child can bind to its parent, a stored ancestor or a preceding sibling. Put referenced siblings
first. For a single-valued navigation, use a distinct lookup for the return link. A cycle through the same
lookup, a bind to a later sibling or a missing row returns 404 and rolls back the insert.

On create, an empty string in a declared single-valued `@odata.bind` leaves the lookup unset. For example,
`{"name":"Demo","parent@odata.bind":""}` saves the name without linking a parent. In a Dataverse v9.2
sandbox probe without `Prefer: return=representation`, a direct POST returned 204 with no body. A multipart
`$batch` returned 200 with a 204 response and no body for the POST inside the change set. Reading each
created row back confirmed a null lookup. You can use the same payload in Mirage with a generated ID.
If Mirage reports 400 `0x80048d19`, check the navigation name against the entity type in `$metadata`.
An empty bind on an undeclared property still fails validation.

A standalone PATCH rejects the same empty string with 400 `0x80060888`. A PATCH inside a multipart batch,
including a change set, ignores that empty link and saves the other fields. Both preserve the existing
lookup. Omit an unchanged lookup to work with either transport. A malformed nonempty reference such as
`/widgets(not-a-guid)` fails in both.

For custom many-to-many relationships, look up the intersect table's `EntitySetName` in `EntityDefinitions`.
Mirage derives it from the intersect logical name plus `set` when the export omits it. Use the navigation
property's `$ref` endpoint to change the links. The intersect set itself is read-only.

To add or remove a link, a user needs Append and Append To on both tables, whichever side the request names. Without one the
answer is 403 `0x80040220`, names the missing privilege and changes nothing (recorded 2026-12-25, two runs, each right taken
away alone). The service of a plug-in that runs as a user follows the same rule in Mirage, which is not recorded.

The parties of an email ask for rights of their own. A create and a `PATCH` with `email_activity_parties` need Append To and
Append on Activity, and each contact that a party names needs Append To on Contact; an address alone (`addressused`) does not.
Without one the answer is 403 `0x80040220` with the missing privilege, and a refused `PATCH` keeps the old parties. An email
without parties needs neither, and a create needs no Write (recorded 2027-01-01, two runs of seven roles at organization level).
Not recorded, and not asked in Mirage: how deep a role holds the two rights in a `PATCH`, a `PATCH` that creates the email, and a
`PATCH` of another activity.

An intersect table has no privileges. Every user reads all its rows, also without Read on the linked tables (read live
2026-12-25 with 17 tables; a user without any role was not tried). A read by key answers 400: "The 'Retrieve' method does not
support entities of type …".

### Batch

Multipart requests accept LF, CRLF or a mixture of both. A part's URL may contain spaces in OData expressions
such as `$filter=name ne null`. Include the HTTP version at the end of each request line.

A multipart `$batch` with more than 1,000 top-level parts returns 400 `0x80060888` before dispatch. Mirage also
limits the total number of requests to 1,000, including change set members (400 `0x80048d19`).
Each multipart change set requires a unique
`Content-ID` per operation. A `$n` URL must reference an earlier operation in that set. A bind to an unresolved ID
fails inside its part. A create with `Prefer: return=representation` provides no entity ID for later references.
Multipart change sets reject nested sets and `GET`.

JSON batches (`{ "requests": [...] }`) return multipart responses. Put dependencies first. A `dependsOn` entry can
name an earlier request or completed atomic group. A forward reference fails before dispatch. Keep members of an
`atomicityGroup` consecutive, give each a `headers` object and include `Content-Type: application/json` on each JSON
record write. An omitted group member's header object produces the observed 500 `0x0`. A JSON group can include a
`GET` with headers.

Without `Prefer: odata.continue-on-error` a batch stops at the first failing part and returns that part's status.
Earlier independent writes stay applied. A change set rolls back as a whole and returns only its failing part.
Mirage queues these operations locally so reads never see a partly applied change set.

### Change tracking

`Prefer: odata.track-changes` on a collection read is applied. The last page carries `@odata.deltaLink`, whose
`$deltatoken` names the store revision. Following it answers `…/$delta` with the changed rows (selected columns), one
`…/$deletedEntity` entry per deleted row (`id`, `reason: "deleted"`) and a new delta link. The change log is in memory,
keeps the last 10,000 changes, and is reset by a restart and, on the Power Pages host, by `POST /_sim/api/reset`.

Rows may be written while a client follows the pages of a tracked read or of a delta: every page resumes after the last
row it delivered, whatever page size each request asks for. A row changed or deleted after the first page comes with the
delta link of the last page. The first read can also show such a row again on a later page.

An elastic table tracks the row of each partition on its own, as recorded. One id can be both changed and deleted in one
answer, in the order it happened. A `$deletedEntity` entry has only the id, so two partitions' deletes are two equal
entries, and a client cannot tell from the entry which partition's row is gone. A row that was changed and then deleted
has one entry, deleted. A changed row carries every column that has a value, whatever `$select` names, except the owning
user and team. Dataverse delivers changes of an elastic table about 15 to 30 seconds late. Mirage does not simulate that
delay: a change is in the next delta at once. A read of an elastic table with `$select` also answers `versionnumber`;
this is recorded for a filtered list.

| Case                                                                                   | Answer                                                                                              |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Token from before a restart or reset, trimmed from the log, or not issued by this host | 400 `0x80044352` (ExpiredVersionStamp), "Please perform a full sync."                               |
| Malformed `$deltatoken`                                                                | 400 `0x80040203`, "Unable to parse the data token: <token>"                                         |
| `$filter`, `$orderby`, `$expand`, `$top` or `fetchXml` with tracking                   | 501 `0x8006088a`, "isn't supported when Change Tracking is enabled."                                |
| `$apply` with tracking                                                                 | 400 `0x80060888`, the same text                                                                     |
| A table whose metadata sets `ChangeTrackingEnabled` false                              | 400 `0x80072491`, "Entity … isn't enabled for change tracking."                                     |
| Caller without Global read on the table                                                | 403 `0x80040220` for `prvRead<Table>`, because the delta lists deleted ids of rows it might not see |

A table created through `EntityDefinitions` is tracked only when the POST or a later PUT sets `ChangeTrackingEnabled`
true; omitted, it is off.

## Queries and metadata

Follow `@odata.nextLink` as returned. Repeat `Prefer: odata.maxpagesize=N` on each request to keep the same
page size. Changing it mid-query can change how many rows remain under `$top`. For a query ordered by a lookup,
Mirage can resume from the saved parent name even if the last row of the previous page has been deleted.
The [portal Web API](dataverse-parity.md#portal-web-api-paging) has separate paging rules.

- Query options `$select`, `$filter`, `$orderby`, `$top`, `$expand`, `$count`, annotations and `$apply` (run by the
  local query engine). Paging with `odata.maxpagesize` and `$skiptoken`. Navigation properties and `$ref`.
  Direct HTTP choice ordering uses numeric option values. For sites where a captured continuation compares
  choice labels, set `observed.dataverseChoiceCursor` to `label`. This can skip or repeat rows
  when label order differs from numeric order. The default `value` compares numeric values throughout.
- A collection query can expand up to 15 root lookups. A sixteenth returns 400 `0x80040203`. The separate ten-collection
  limit still applies.
- A collection query can expand a many-to-many navigation at its root, also beside a lookup that expands another
  lookup. It answers 400 `0x80060888` when the many-to-many navigation has a nested `$expand`, sits below another
  expansion, or stands beside a collection that has a nested `$expand`. The message names the nested navigation. A
  read of one row by its key accepts these queries.
- A collection query counts **all joined lookup links**, as the recorded v9.2 organization does. Seven lookups with a nested parent each plus
  one more root lookup succeeded. Eight with a parent each returned 400 `0x8004430d`, even in a batch.
  A keyed row read accepted sixteen. Split a wider query. The limit is `QueryLinkEntityLimit` under `platform`, as for
  FetchXML: 15 by default. Only the default is recorded.
- `fetchXml` queries, and `savedQuery=<id>` / `userQuery=<id>` from stored FetchXML (also on a collection-valued
  navigation, many-to-many included).
- Collation: grouping and distinct compare under the organization collation (`settings.collation`, default `CI_AI`, as
  `$filter` equality): OData `groupby`, FetchXML `distinct`, `groupby` and `countcolumn` with `distinct`, and TDS
  `DISTINCT`, `GROUP BY`, `UNION` and string comparisons fold case and accents; an `_AS` collation keeps accented
  variants apart. A folded group answers the value of its first stored row.
- Primitive `/$value` and `/$count` text responses carry the Dataverse UTF-8 BOM, also in batch parts.
- The HTTP JSON writer normally emits ten fractional digits for money and decimal columns. Exact numeric tokens
  that would lose digits in a JavaScript number keep their scale. Formatted currency values use the row's
  currency when available. Select `_transactioncurrencyid_value` explicitly when a page mixes rows with and
  without money values. The first row affects whether Mirage adds the lookup implicitly.
- The service document and CSDL advertise `EntityDefinitions`, `RelationshipDefinitions` and
  `GlobalOptionSetDefinitions` beside the entity sets the exported model defines. `$metadata` declares the complex types
  `OrganizationDetail`, `RolePrivilege` and `RetrieveMetadataChanges` and a single `ownerid` navigation typed
  `principal`. `ownerid` and customer columns are `LookupAttributeMetadata` with `AttributeType` `Owner` or `Customer`.
  The default HTTP `$metadata` response includes alternate keys declared by the model. A lookup in a key uses
  its `_<column>_value` property path. A `uniqueidentifier` column with a relationship, such as `seriesid` or `stageid`,
  is a plain `Edm.Guid` property and keeps its name in every read, also in the portal Web API. File and image properties use `Edm.Binary`. A user-local timestamp
  displayed as a date still uses `Edm.DateTimeOffset`.
  `OwnershipType` is `UserOwned`, `OrganizationOwned` or `BusinessOwned` (the security tables).
- `EntityDefinitions` carries `Privileges` (`SecurityPrivilegeMetadata`: the table's rights as the seeded `privilege`
  rows name them, with their `PrivilegeId`; `PrivilegeType` by member name), also under `$select` and as the property
  path `EntityDefinitions(<key>)/Privileges` with `$select`. A user-owned table has eight rights at every depth; an
  organization-owned one has no `Assign` or `Share` and Global depth only. The SDK messages (`RetrieveEntity`,
  `RetrieveAllEntities`, `RetrieveMetadataChanges`) add them only when their filters ask.
  `GlobalOptionSetDefinitions` rejects `$filter`. `ManagedPropertyDefinitions` answers the platform's own managed
  properties, or the list in `state.dataverse.managedProperties`.
- Reading definitions needs privileges (recorded 2026-12-25, two runs with twelve kinds of callers). Every read of
  `EntityDefinitions` and `RelationshipDefinitions`, also of one part, a count or an absent name, and
  `RetrieveMetadataChanges` need `prvReadEntity`, `prvReadAttribute` and `prvReadRelationship`, asked in this order, whether or
  not relationships are read. `GlobalOptionSetDefinitions` needs `prvReadOptionSet`, `ManagedPropertyDefinitions`
  `prvReadCustomization`. System Administrator, System Customizer and Basic User have all of them, at Global. The refusal is
  403 `0x80040220` with a `SecLib::CheckPrivilege failed` text that names the first missing privilege. An unknown property
  in `$select` or `$expand` is refused before that. Not recorded, and not checked: `$metadata`, the service document and
  the SOAP metadata requests. No caller was asked for `prvReadAsyncOperation` or `prvReadEntityKey` to read `Keys`. The functions
  `RetrieveEntity`, `RetrieveAllEntities` and `RetrieveAttribute` follow the rule of the definitions; that was not recorded.
- `IsOptimisticConcurrencyEnabled` is recorded for the platform's own tables; it is null for a table that was not recorded,
  such as `lead`. `HasNotes` is true exactly for the targets of `annotation.objectid`.
- Operations are declared from a platform contract catalogue that keeps native action/function kinds, overloads,
  parameter order, nullability and nested types; project custom APIs keep their authored signatures. A declared
  operation does not mean every option's business semantics are implemented.

Repeated reads of table definitions are kept, as the organization keeps them. The sixth read of one address answers with an
`ETag` made of the organization's language and the metadata version, and its body answers every later read, whatever the
request accepts or prefers. `If-None-Match` with that tag answers `304`. This covers the table list, one table, its type cast
and children named by key; a metadata change starts again.

### Repeated reads

With `dataverse.readCache: true`, Mirage keeps the answer of a record read and sends it again for the same request of the
same caller. Use it when many clients ask the same questions, for example the browser sessions of a test run. Every
committed change of the organization drops all kept answers: a row, a role, a share, a team, a definition, a setting, a user,
a Solution import or a source reload. A change of the simulated clock drops them too.

- Only a `GET` of a table or of one row is kept, outside `$batch`, and only an answer `200`. The address and every header that
  can change the answer must be the same, and so must the user, the impersonated user and the application.
- Token checks, service protection limits, request ids and traces work as for any other read.
- These reads always run: relative dates and times without a day, stored views (`savedQuery`, `userQuery`), change tracking,
  files, calculated columns that use the current time, tables with an external provider, rows with a time to live, access
  through a record filter, and tables with a plug-in step on `Retrieve` or `RetrieveMultiple`. With traces at the level
  `full`, every read runs.
- The answers take 64 MB and 5,000 entries at most. The ones used least recently go first.

It is off by default for two reasons. While a write is running, a kept answer shows the last committed rows, and a read that
runs can already show rows of that write. And an extension module or a data pack can read a source that Mirage does not see:
its answer would stay the same until the next change in the organization.

### Reads on more than one thread

Mirage answers all requests on one processor core. With `dataverse.readWorkers`, for example `2`, record reads of the Web API
run on that many more threads. Use it when several clients read large tables at the same time, for example the browser
sessions of a test run. The answers are the same as without it.

- Each worker holds a copy of the organization. Every committed change is sent to all copies before anybody can read it, so a
  client sees its own confirmed write in its next read.
- Failure rules, sign-in, service protection limits and [kept answers](#repeated-reads) come first, on the main thread. Limits,
  traces, counters and the request log take a read of a worker as any other. The time of a read is that of the main thread,
  also after the simulated clock was changed.
- Each worker needs memory: about five times the size of the saved state, and about 100 MB for itself. Start with `2`.
  `GET /_sim/api/dataverse` names the workers, how many are ready, their memory and the number of their answers; preflight
  names them too (`DATAVERSE_READ_WORKERS`).
- A copy takes a moment to make: at the start, and again after a source reload or another change that is not a normal write.
  The main thread answers until the copies are ready.
- When a worker ends or gives no answer for a minute, the main thread answers its reads and a new worker starts
  (`READ_WORKER_RESTARTED`). After five restarts in ten minutes no other one is started (`READ_WORKERS_STOPPED`).

These requests stay on the main thread:

- All writes, messages, functions, `$metadata`, table definitions, `$batch`, `$value`, files, SOAP and SQL.
- Change tracking, `odata.metadata=full` and `respond-async`.
- Every answer other than `200`. A worker hands such a read back, so a refused read costs time twice.
- Tables with a plug-in step on `Retrieve` or `RetrieveMultiple`, virtual tables, tables of the site, tables with an external
  provider and tables that Mirage keeps on disk.
- Calculated columns, formula columns and hierarchies with code of a data pack, and notes, attachments and images when a
  storage provider holds their bytes.
- With traces at the level `full`, every read.
- Every read, when an extension module or a data pack brings other code that can take part in reads. `READ_WORKERS_STOPPED`
  names it.

Workers do not make a write itself faster. They keep the main thread free, so a write waits less for the reads of others.
One client that sends one request after the other gains nothing. A worker runs one read at a time, so a short read can wait
for a long one: more workers help there.

## Messages

An unknown action, or an operation called with the wrong verb, answers 404 "No HTTP resource was found ...", with an
empty error code; an unknown function call (`Name()`) answers 404 `0x80060888` ("Resource not found for the segment
..."). Operations declared with platform signatures but not implemented answer 501 unless a project handler
supplies one: synchronous `UninstallSolution` and `ImportSolutions`, `_Downloademailasattachment`,
`_InvokeHideReserveEntities` and `cascadeAsync_SuccessAPI`. `_SyncKnowledgeManagementSettings` answers 204 and changes
nothing.

A standard operation Mirage has no handler for, such as `CloseIncident`, answers 501 "The standard operation
'CloseIncident' is not simulated by Mirage.", at the service root or bound to a row or a table. These are the actions
and functions in Microsoft's Web API reference for Dataverse and in the table reference of Dynamics 365. A custom API or a
registered operation of such a name answers as usual. Any other name keeps the 404, also a message that only the SDK or the
platform itself uses. This was recorded for `Send`, `Import`, `UtcTimeFromLocalTime`, `ExecuteFetch` and
`RetrieveMembersTeam`. Mirage runs `ExecuteFetch` over SOAP.

When such a 404 names a platform message that Mirage does not run on the Web API, the diagnostics list
(`/_sim/api/diagnostics`) has one `OPERATION_NOT_SIMULATED` warning with the name in `operation`. A mistyped name has none.

### Records and bulk

- Create, read, update, delete and upsert. Upsert by alternate key (`PATCH /<set>(<key>=<value>)` without `If-Match`,
  `UpsertMultiple`, SDK `Upsert`): when the record exists, body values for the URL key columns are dropped; when it does
  not, the body's key values win and only missing ones are copied from the URL.
- For standard-table Web API `CreateMultiple`, `UpdateMultiple`, `UpsertMultiple` and `DeleteMultiple` requests,
  include `"@odata.type": "Microsoft.Dynamics.CRM.<logical name>"` on each target. A leading `#` also works.
  By default (`required`), a row with data but no type, an unresolved type or an unexpected action parameter
  returns 400 `0x80048d19` before any target is written. An empty object in `UpdateMultiple` returns 400 `0x80040216`.
  For legacy local clients that omit the type, set [`observed.dataverseBulkTargetType`](../../docs/configuration.md)
  to `inferred`. This setting leaves SDK calls and elastic tables unchanged.
- When `UpdateMultiple` or `UpsertMultiple` repeats an existing row on a standard table, the columns of its entries are
  merged and the first value of a column stays. `statecode` and `statuscode` follow
  [their own steps](dataverse-plugins.md#bulk-messages). Repeating a new primary ID in `UpsertMultiple` fails the request
  with 412 `0x80040237` and leaves all records unchanged.
- The bulk messages of an elastic table have [steps of their own](dataverse-plugins.md#bulk-messages-of-an-elastic-table).
- `DeleteMultiple` deletes on elastic tables. On a standard table it validates `Targets` (an empty array returns
  400 `0x80040800`), runs bulk and per-record PreValidation, then answers 405 `0x8004023b` "DeleteMultiple has
  not yet been implemented" and deletes nothing.
- `WhoAmI`, `RetrieveVersion`, `RetrieveCurrentOrganization`, `RetrieveTotalRecordCount`, `RetrieveUserPrivileges`,
  `RetrievePrincipalAccess`, `RetrieveMetadataChanges`, `GrantAccess`, `ModifyAccess`, `RevokeAccess`.
- `Merge` for `account`, `contact`, `lead` and `incident`: the target gains the subordinate's empty values and
  `UpdateContent` applies (not on `incident`); ownership, audit and state columns are never copied.
- `InitializeFrom`, `CalculateRollupField`, `IsValidStateTransition` and `FormatAddress`.
- When updating an appointment, supply both times to move the window. An end before the start returns 400 if
  you send both times. Changing just one time past the other moves both to that time, producing a zero-minute
  appointment. Clearing either time returns 400. Scheduling keeps the appointment open. Completing it records
  the scheduled minutes as actual minutes, while cancelling it records only the end time.
- `activitypointer` is a read-only view over the activity tables, read through each source table's privileges,
  ownership and sharing. A read needs `prvReadActivity`; `$filter`, `$orderby`, `$count` and paging work on the combined
  rows, single-row `$expand`, property and `$value` reads go to the source table, and other verbs are refused.

### SOAP Organization service

`/XRMServices/2011/Organization.svc/web` answers these messages through the same record handlers; any other message
answers a SOAP fault (HTTP 500):

- Body operations: `Create`, `Retrieve`, `RetrieveMultiple`, `Update`, `Delete`, `Associate`, `Disassociate`.
- Execute messages: `Upsert`, `CreateMultiple`, `UpdateMultiple`, `UpsertMultiple`, `DeleteMultiple`, `Assign`,
  `SetState`, `WhoAmI`, `RetrieveVersion`, `RetrieveCurrentOrganization`, `RetrieveTotalRecordCount`,
  `RetrieveUserPrivileges`, `RetrievePrincipalAccess`, `GrantAccess`, `ModifyAccess`, `RevokeAccess`, `ExecuteFetch`,
  `ExecuteMultiple`, `ExecuteTransaction`. The
  `*Multiple` messages run the Web API actions of the same names: `DeleteMultiple` works on elastic tables only, and
  `UpsertMultiple` answers one `UpsertResponse` (`RecordCreated`, `Target`) for each target. On a standard
  table `DeleteMultiple` faults with -2147220933 (`0x8004023b`) and deletes nothing, as recorded. `CreateMultiple` and
  `UpsertMultiple` were recorded on standard and elastic tables. On an elastic table these three messages answer no
  `x-ms-session-token`, as recorded; a write of one row does.
- Queries: `QueryExpression`, `QueryByAttribute` and `FetchExpression`, run as FetchXML.
- Metadata: `RetrieveEntity`, `RetrieveAttribute`, `RetrieveAllEntities`, `RetrieveOptionSet`,
  `RetrieveAllOptionSets`, `RetrieveRelationship` and `RetrieveMetadataChanges` (typed nested metadata queries and
  deletion stamps).
- Any registered Web API action or function, named by `RequestName` on a generic `OrganizationRequest`
  (`ExecuteWorkflowRequest` among them). A generic request without `i:type`, as WCF sends it, is read the same way. The
  `ExecuteResult` of a generic request names no type, as recorded, so the SDK reads it as an `OrganizationResponse`. A
  typed request gets its typed response. The same holds for each response in `ExecuteMultiple` and `ExecuteTransaction`.
  An `Entity` argument names its row by `Entity.Id` or its key column, and may
  hold party lists (`EntityCollection` values such as `requiredattendees` or `to`). `Create` and `Update` still refuse a
  party list.
  Parameters are read as the type the operation declares, so a custom API takes `decimal`, `Money` and `OptionSetValue`
  values. SDK requests that name the bound row in a parameter of their own (`AddMembersTeam`, `RemoveMembersTeam`,
  `AddToQueue`, `AddPrivilegesRole` and the other team, role and record team requests) run the bound action.
- Values carry the SDK type of their column, also a whole number: a decimal column answers `decimal`, a float column
  `double`, a `bigint` column `long`. A column without a value is not part of `Entity.Attributes`. A retrieved `Entity`
  can be sent back whole: the columns the platform derives (`exchangerate`, `<money>_base`, the parts of a file or image
  column) are left out of the write.
- `FormattedValues` holds the label of a number, amount, date, choice and yes/no column and the row's name for a lookup;
  text and ids have none. An amount brings `transactioncurrencyid`, and the key column always comes back, both unasked.
- `KeyAttributes` take text, number, choice, date and lookup (`EntityReference`) columns.
- `Upsert` finds the row by `KeyAttributes` when the target has them. When the target also has an `Id`, the answer on a
  standard table depends on which rows exist, as recorded; an `IOrganizationService` call of a plug-in answers the same:

  | `Id`    | Key value | Answer                                                                                     |
  | ------- | --------- | ------------------------------------------------------------------------------------------ |
  | exists  | exists    | The row of the key is updated, `RecordCreated` false                                       |
  | exists  | unknown   | `0x80060891` "A record with the specified key values does not exist in <table> entity"     |
  | unknown | exists    | `0x80060892` "Entity Key <key> violated. …", with the display names of the key and columns |
  | unknown | unknown   | A row is created with that `Id`                                                            |

- A value for a file column in `Create`, `Update`, `Upsert` or a `*Multiple` message is ignored without an error, whether
  it is `null`, another row's file id or an unknown id, as recorded. Use the file upload messages and `DeleteFile`.
- A failing request in `ExecuteTransaction` answers HTTP 500 with an `ExecuteTransactionFault`. In `ExecuteMultiple` the
  fault is in its item, and `IsFaulted` is true. `/_sim/api/diagnostics` lists the failed items, and the
  [request log](#which-requests-an-application-repeats) counts them.

### Metadata writes

Metadata writes need the message's metadata privilege (`prv*Entity` or `prv*Attribute`), which System Administrator and
System Customizer hold, and a [simulation level](simulation-levels.md) that allows schema changes: in dry run they
answer 403 `0x80040216` ("Schema changes require deep simulation. ...").

- Tables: `EntityDefinitions` POST, PUT, DELETE. A created table is user-configured and `dataverseOnly`. A PUT of a
  standard or Solution table changes its labels only (`DisplayName`, `DisplayCollectionName`, `Description`); a change
  of its other settings answers 400. `IsAuditEnabled` (`{ "Value": true }`) in a POST or PUT turns table auditing on or
  off; without it a new table is not audited.
- Columns: `Attributes` POST, PUT, DELETE; they are kept with the table across Solution refreshes. PUT and DELETE
  address the column as `Attributes(<MetadataId>)` or `Attributes(LogicalName='…')`. `IsSecured` and `IsAuditEnabled`
  in a POST or PUT turn column security and column auditing on or off. A file or image column's `MaxSizeInKB` (a
  positive integer on PUT), and an image column's `CanStoreFullImage`, are stored on POST and PUT, and every upload
  route enforces the stored `MaxSizeInKB`. A column that a Solution or the platform defines cannot be changed or
  deleted here (400 `0x80060888`); change it in the Solution. A POST with the name of a custom column, the
  primary name, the key or a lookup of the table, in any letter case and with any type, answers 400 `0x80047013` with the
  name as it was sent. A name without a customization prefix, such as `createdon`, answers 400 `0x80044366`.
- Alternate keys: `Keys` POST and DELETE (`Keys(<MetadataId>)` or `Keys(LogicalName='…')`). A new key is `Pending`
  with a system job `Create index for {key} for table {table}` that checks its non-empty values under the record
  pipeline's collation: unique values make it `Active`, duplicates make it `Failed` and fail the job naming them.
  `ReactivateEntityKey` reruns the job. Keys imported by `ImportSolution` get the same job; a seeded key whose rows
  already repeat starts Failed with an `ALTERNATE_KEY_DUPLICATES` diagnostic.
- Relationships: `RelationshipDefinitions` POST (one-to-many, many-to-many), PUT and DELETE. GET, PUT and DELETE
  address a relationship as `RelationshipDefinitions(<MetadataId>)` or `RelationshipDefinitions(SchemaName='…')`; a GET
  may cast to `Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata` or `ManyToManyRelationshipMetadata`. The intersect
  table of a many-to-many relationship has no privileges.
- Lookups: `CreateCustomerRelationships`, `CreatePolymorphicLookupAttribute`.
- Choices: `GlobalOptionSetDefinitions` POST, PUT, DELETE; `InsertOptionValue`, `UpdateOptionValue`,
  `DeleteOptionValue`, `OrderOption`, `InsertStatusValue`, `UpdateStateValue`. The actions change the list of any choice
  column and of any global choice, a standard or Solution one included; the change survives a restart and a source
  reload, and is exported. A global choice of an unmanaged Solution source that no column uses can be deleted; a managed
  one (`0x8004F013`), one in use (`0x8004F01F`) and a system one (`0x80048404`) cannot. A choice column created here or
  by `ImportSolution` accepts only its options and writes its formatted value from them or from its global option set.
- A table created here or imported has `statecode` and `statuscode` (Active and Inactive, or the imported lists); an
  elastic table has neither.
- A new app is hidden from a plain read until `PublishXml` or `PublishAllXml` publishes it. `RetrieveUnpublished` and
  `RetrieveUnpublishedMultiple` show it before that, with `componentstate` 1. A GET by id answers 404 `0x80040217`.
  `PublishXml` refuses a new app without a site map with 400 `0x80050114`: give it one with `AddAppComponents`. Not recorded:
  `PublishAllXml` with such an app. Mirage publishes it. A new view or form is published from the start.
- A change of a published app, view or form waits for a publish. Until then a plain read, `?savedQuery=`, SOAP, SQL,
  `ExportSolution` and the pages of an app keep the former values. `RetrieveUnpublished`, `RetrieveUnpublishedMultiple` and
  the answer of the change have the new ones, with `componentstate` 1. `PublishXml` publishes an app and a dashboard by its
  id, and views and forms by their `<entity>`; `PublishAllXml` publishes all. A change that waits stays through a restart
  and goes with its row, a reset, or an import that writes the same columns. A changed source file shows at once, and so
  does an import. Online an unmanaged import over a view with a pending change waits for a publish itself.
  - `versionnumber` and `modifiedon` of the plain read move with the change. `RetrieveUnpublished` has the next version and
    the same time. The publish gives both one new version and keeps `modifiedon`.
  - `statecode` and `statuscode` count at once, without a publish.
  - A change back to the published values waits too: `componentstate` stays 1 until the publish.
  - Not recorded, because it is outside the purpose of a local development tool: the images of a step, and the version
    that `If-Match` takes while a change waits. Mirage takes both.
  - An edit in `/_sim/` shows at once and replaces what waits for the same columns. Column security hides a value that
    waits as it hides the stored one.
- `CopySystemForm` always makes a new form, which is published at once. `Target` gives its `formid` and `name`; other
  columns of `Target` are not recorded and not read. Without a name the copy is called like its source with a `1` at the
  end. The `formid` of a form that exists is refused with 412 `0x80040237`, and an `@odata.id` in `Target` is ignored. In
  SOAP the source is `SourceId`; the refusal is a fault with the same code, but online its text is the one of SQL Server.
- `PublishXml` and `PublishAllXml` are accepted (other writes already apply) and run the plug-in steps registered on the
  `Publish` and `PublishAll` messages; `PublishAllXmlAsync` is a type 204 system job.

### Files and images

- Single upload: `PATCH` of a file or image column with the bytes as body. Chunked: `InitializeFileBlocksUpload`,
  `UploadBlock`, `CommitFileBlocksUpload` (sessions live in memory; a restart drops them).
- To replace a note's attachment, pass the existing note as `Target` to `InitializeAnnotationBlocksUpload` and
  `CommitAnnotationBlocksUpload`. Use the same caller and note ID for both requests. The caller needs permission
  to update the note. A successful commit returns the original `AnnotationId` and the new `FileSizeInBytes`.
- Download: `$value` (ranged reads included), `InitializeFileBlocksDownload` and `DownloadBlock`. `DeleteFile` clears
  the column.
- A value for a file column in a create, update, upsert, deep insert or `*Multiple` message is ignored without an error,
  whether it is `null`, another row's file id or an unknown id, as recorded over the Web API and
  [SOAP](#soap-organization-service). The other columns are written, and the row keeps its file. The file id of a
  finished temporary upload is ignored too; this is not recorded. A text that is no id answers 400 `0x80060888`, and so
  does the token of an upload that has not finished. A `PreOperation` step cannot set a file column either. An upsert
  that replaces an elastic row removes its files. Use an upload, the file messages, `DELETE` of the column or
  `DeleteFile` to change a file.
- A `PUT` or `PATCH` of a file column with an empty body answers 400 `0x80060888` "Validate the request.", and the row
  keeps its file.
- The same request to an image column answers 204 and **removes the image**, as `null` or `DELETE` does, with any content
  type or none. The row takes a new version even when it had no image. Check in your code that there are bytes before you
  send them. One byte that is no image answers 400 `0x80072553`, `{"value":""}` answers 400 `0x80040216`, and both keep
  the image (recorded 2026-12-24, two runs).
- These Web API requests run the `Update` plug-in steps at depth 1, at `PreOperation` and `PostOperation` alike (recorded
  2026-12-24, two runs, on an image column, whether it keeps the full image or a thumbnail only, and on a file column):

  | Request                                          | `Target`, besides the modification columns             | Step filtered on the column |
  | ------------------------------------------------ | ------------------------------------------------------ | --------------------------- |
  | `DELETE` of an image                             | `<column>` null, `<column>id` null                     | runs                        |
  | `DELETE` of an empty image column                | `<column>` null                                        | runs                        |
  | `PUT` of an image column without a byte          | `<column>` an empty `byte[]`, `<column>id` null        | runs                        |
  | `PUT` of an image into an **empty** column       | only `<column>id`                                      | **does not run**            |
  | `PUT` of an image over **another image**         | no message; the row version and `modifiedon` stay      | does not run                |
  | `PUT` or `PATCH` of a file into an empty column  | `<column>` the file id                                 | runs                        |
  | `PUT` or `PATCH` of a file over **another file** | **two** updates: `<column>` null, then the new file id | runs **twice**              |
  | `DELETE` of a file                               | `<column>` null                                        | runs                        |
  | `DELETE` of an empty file column                 | no message; the row version and `modifiedon` stay      | does not run                |
  | `CommitFileBlocksUpload` of a file column        | `<column>` the file id                                 | runs                        |
  | `InitializeFileBlocksUpload`, `UploadBlock`      | no message                                             | does not run                |

  `<column>_name` is never in the `Target`, and a step filtered on another column does not run. The parent context of the
  updates of a `PUT` or `PATCH` of a file is `CommitFileBlocksUpload`, and that of a `DELETE` is `DeleteFile`. A new image
  has `CommitFileBlocksUpload` too, and the `DELETE` of an image is an `Update` of its own (recorded for the portal).

  An image that replaces another one keeps the `ETag` of the row and shows no change in change tracking. Do not wait for a
  step there: clear the column first, or write the row too. A step on a file column can see null first when a file is
  replaced: do not take that for a removal.

  **A step at `PreValidation` cannot refuse a file.** It never runs for a `PUT` or `DELETE` of a file column, so register it at
  `PreOperation`. The finding `PLUGIN_STEP_FILE_COLUMN_NOT_RUN` names such a step once. A step at `PreOperation` or
  `PostOperation` that refuses answers 400 `0x80040265` with its text, and the old file and the row stay. When a file is
  replaced, the first update is refused, so the step does not see the new file (recorded 2026-12-24, two runs).

  The portal's `PUT` and `DELETE` of a file run the steps too. A step at `PreOperation` that refuses answers 400 `9004010D`
  with `cdscode` `0x80040265` and without its text, and the old file and the row stay; the finding `PLUGIN_STEP_REJECTED`
  has the text. The messages, their parent and the `Target` values are those of the Dataverse request (recorded 2026-12-24,
  two runs).

  The portal's `PUT` and `DELETE` of an image run the steps of the table above, too. This was recorded on a column that keeps
  the thumbnail only (2026-12-24, two runs). Mirage does the same for a column that keeps the full image.

  Not recorded, and local choices: `PreValidation` steps of an image column and of `CommitFileBlocksUpload` run; asynchronous
  steps, cloud flows, workflows and auditing get the same messages; a refusing step on an image column, and one that refuses
  only the second update of a replaced file, leave the file and the row as they were; a `PATCH` of an image is treated as the
  `PUT`; an empty `PUT` of a thumbnail-only column and a column that is not the primary image follow the table; a
  `CommitFileBlocksUpload` over another file sends one update. These requests run no steps in Mirage and take a new row
  version, because no recording exists: a chunked upload of an image, a file sent in ranges, `DeleteFile`, elastic tables, the
  portal's `PATCH` of a file or an image, and the file calls of a plug-in handler.

- A note whose `filename` has a blocked extension answers 400 `0x80043e09`, also as `.exe`, `x.exe.`, `x.exe..` or with
  a blank at the end. The note `x.exe::$DATA` is accepted and **stored as `x.exe$DATA`** (recorded 2026-12-24, two runs).
  Mirage removes the colons of every note name; only this name was recorded. It refuses `x.exe::$DATA` for a file column
  and for the attachment of an activity, which was not recorded.
- `<column>_name` of an elastic row is null, although the row has a file. Mirage still names the file in
  a download; that was not recorded.
- [The name of a file in a read](dataverse-parity.md#file-names-in-the-dataverse-web-api) depends on the first row.
- `null` in an image column of a Web API write removes the image.
- The portal Web API (`/_api`) ignores a value for a file column too ([recorded answers](dataverse-parity.md)). Forms
  keep a local choice, because no recording exists yet: `null` removes the file, and the file id of another row answers
  400 `0x80040203`.
- Downloads answer `Content-Disposition` with `filename=<name>` when the name is an HTTP token, else a quoted ASCII
  fallback and `filename*=UTF-8''<name>`. `x-ms-file-name` on
  a download is the name when printable ASCII, else its UTF-8 percent-encoding; an upload header in raw UTF-8 bytes is
  decoded. A file's MIME type comes from its extension.
- File and image columns come from the table mapping's `fields` and its Solution `fieldMetadata`, which every Solution
  table has: a Power Pages site does not need `Webapi/<table>/enabled` for it. A standard table also
  keeps its own file and image columns, such as `contact.entityimage`, when a Solution customises other columns of it.
  The size limit is the column's `MaxSizeInKB`: a project mapping's `MaxSizeInKB`, the value a metadata POST or PUT stored, or the exported
  `MaxValue` of a Solution file or image column; without one, the file and image defaults apply. An upload over it
  answers 400 ("Attachment file size is too big." for a file; "Error occured when processing image. Reason: File size
  is too big. …" for an image). A single `PATCH` is checked when it is sent. A chunked upload is checked at
  `CommitFileBlocksUpload`, so `UploadBlock` accepts blocks that exceed the column's limit together. Each `UploadBlock`
  has its own limit of 4 MB. Only note and email attachments are also checked against the organization's attachment
  limit as each block arrives. An image whose blob is missing reads null and records `STORAGE_OBJECT_MISSING` (see
  [storage providers](storage-providers.md#routing)).

### Solutions

Mirage follows only the main rules of Dataverse Solutions. Test the details of layers, patches and upgrades in Dataverse.

- Each Solution source with a manifest is listed at start as a `solution` row (unique and display name, version,
  managed flag, `isvisible`) with its `publisher` row and a `solutioncomponent` row per root table, role and column
  security profile. Solution and publisher ids derive from the organization and the unique names, so a restart lists
  the same solutions; a component row gets a new id each time it is written (each dry-run start). As in Dataverse, each
  table is also a component of the `Default` solution (`Default Solution`, its fixed id). Rows follow a changed source at the next start, except
  values changed through the API, components removed from the solution and solutions an import created.
  Other root component types are not listed.
- Deleting an unmanaged solution leaves its components: tables, roles, column security profiles, masking rules, and what
  they give to users and teams. Uninstalling a managed one (`UninstallSolutionAsync`, or a
  `DELETE` of its row) [deletes its components with their data](#uninstalling-a-managed-solution), and is refused while
  another component depends on them. Both outlast a restart although the source is still configured: importing the solution, or a
  new state, brings it back.
- A solution's version is stored and exported as written: `1.0` and `1.0.3` are not padded to four parts. A Solution
  that states none gets `1.0`. `ImportSolution` takes any text. A create or update of the `solutions` row takes two to
  four numeric parts; anything else answers 400 `0x8004f01e` (only the create refusals are recorded).
- `ExportSolution` (`prvExportCustomization`) returns the zip as `ExportSolutionFile`, including metadata written with
  `MSCRM.SolutionUniqueName`. A solution listed from a source exports what the source holds (tables with their forms and
  views, choices, relationships, workflows, plug-ins, web resources, apps and its other components) with the changes
  made through the API since, also without that header. An imported solution does the same. One that several sources hold
  exports the files of all. A YAML file that is no component is exported as it is. An installed managed solution cannot be exported: 400 `0x80048036`, or a failed job for
  `ExportSolutionAsync`. A base solution with child patches cannot be exported until they are removed or rolled up.
  A patch is exported by its own unique name. The ZIP holds only what was added to the patch, and its `solution.xml` names
  the parent in `<ParentUniqueName>`. `ImportSolution` does not read that element: it lists the patch as a solution
  without a parent.
  `ExportSolutionAsync` and `DownloadSolutionExportData` expose the job and download.
- `ImportSolution` (`prvImportCustomization`) requires `CustomizationFile`, `OverwriteUnmanagedCustomizations`,
  `PublishWorkflows` and `ImportJobId`, as every non-nullable value parameter of an action is required. It reads
  `CustomizationFile` (base64 zip): tables, supported columns, global
  choices, relationships and alternate keys, plus app, site-map, form, view and workflow definitions with their GUIDs
  and opaque asset bytes. A failed import rolls everything back and keeps the failure in its `importjob` row; a file
  that is not a solution archive answers 400 `0x80060888` before any `importjob` row exists.
  `ImportSolutionAsync` answers `AsyncOperationId` and `ImportJobKey` and imports on a later tick.
- An export states, and an import applies, the settings of a table and its columns: descriptions, `AutoNumberFormat`, the
  default of a choice and a Yes/No column, column security, auditing and search settings, option colours and
  descriptions, the precision source of a money column, the size limit of a file or image column, whether an image column stores the full image, the labels and
  requirement level of a lookup, and the definition of a calculated, rollup or formula column. A setting that an
  archive leaves out keeps its default; a secured column that an import replaces stays secured unless the archive says
  `<IsSecured>0</IsSecured>`.
- Layers: each managed import adds a layer to the component's stack. The incoming definition becomes active when its
  layer is the top managed layer and no unmanaged customization is on top; `OverwriteUnmanagedCustomizations` only
  decides whether such a customization is replaced. A component that no managed solution has yet is
  [taken over](#uninstalling-a-managed-solution) without that option. What a request changed in a
  view, form, app, web resource, process, site map, connection reference, environment variable or its value counts as such a
  customization, published or not: an update leaves all columns of that component as they are, and a component that
  nobody changed gets the new version. Learn describes this
  [for solution components](https://learn.microsoft.com/troubleshoot/power-platform/dataverse/working-with-solutions/changes-not-effective-solution-import);
  it is recorded only for a plug-in step.
  Switching a process on or off does not count (a local choice).
  A web resource or flow of which you changed only other columns gets the content of the new file (a local choice). An unmanaged import always overwrites the definitions it brings,
  the names, collection name and description of a table included ([documented](https://learn.microsoft.com/power-apps/maker/data-platform/import-update-export-solutions),
  not recorded). A name, description or language that the archive leaves out stays (a local choice).
  Managed tables, keys, relationships and global choices report `IsManaged: true`, and so does every column of a managed
  table, its primary name and system columns included. A metadata `DELETE` of one answers `0x8004F013` ("Deletion cannot
  be performed when … is managed (solution …)"; the 400 status is a local choice), and a `PUT` is accepted (as an
  unmanaged layer on top) only while the top managed layer is customizable, else 400 `0x80047008` ("The specified
  attribute <table>.<column> is not customizable", or "The specified entity <table> is not customizable" for a table).
  The archive's `IsCustomizable` on a table (`<entity>`) and on a column decides it. `RemoveActiveCustomization`,
  `RemoveActiveCustomizations` (a function:
  `RemoveActiveCustomizations(SolutionComponentName='attribute',ComponentId=…)`) and
  `BulkRemoveActiveCustomizationsAsync` restore the top managed definition.
  `RetrieveComponentLayers(ComponentId=…,SolutionComponentName='attribute')` lists the layers bottom first as
  `msdyn_componentlayer`-style rows (empty for a component no managed solution carries); this function is Mirage's own.
- `CloneAsPatch`, `CloneAsSolution`, `StageSolution` (checks without importing), `StageAndUpgrade` (and async; imports
  the new version and applies the upgrade), an import with `HoldingSolution` (leaves the upgrade pending),
  `DeleteAndPromote` (applies it) and `UninstallSolutionAsync` (removes a managed solution's components after a
  dependency check and restores the layer below). Failed imports and blocked removals keep the prior state.
- Choice options: an import adds and updates options, those of status reasons and standard columns included, and deletes
  none. Applying an upgrade removes the options the new version no longer has, and an uninstall takes back the ones the
  solution brought, unless another layer or the choice itself has them.
- `AddSolutionComponent`, `RemoveSolutionComponent`, `UpdateSolutionComponent` (stores its setting strings
  uninterpreted), dependency queries and async component additions share one membership model. A metadata component's
  id is its `MetadataId`, the one the metadata endpoints return; a relationship's derives from its lower-cased schema
  name.
  They take the unique name of a patch as well. A new patch has no components. A base solution with patches is refused
  with `0x80048538`, and the message names the ids of the patches.
- An import adds the environment variable definitions and values of the zip as rows. A definition that the organization
  has under the same schema name keeps its row and id, and has one value. An import with
  `OverwriteUnmanagedCustomizations` replaces what such a row holds; without it, a definition or value that you changed
  since the last import stays, as for forms and apps; the first managed solution
  [takes it over](#uninstalling-a-managed-solution). An uninstall removes the rows
  the solution brought or took over. A
  Secret variable with a plain value is refused. The id of a new definition is a local one, because its file has none.
  What an unmanaged import does in Dataverse with a value that is already there is not recorded.
- An import also adds the connection references of the zip as rows. One that the organization has keeps its row and its
  connection.
- `ComponentParameters` of `ImportSolution`, `ImportSolutionAsync`, `StageAndUpgrade` and `StageAndUpgradeAsync` gives
  environment variables and connection references of the zip or of the organization their values
  ([documented](https://learn.microsoft.com/power-apps/developer/data-platform/webapi/reference/importsolution)):
  `environmentvariablevalue` entities with `schemaname` and `value`, and `connectionreference` entities with
  `connectionreferencelogicalname`, `connectionid` and, if you want to change them, `connectorid` and
  `connectionreferencedisplayname`. Such a value replaces the one of the zip and the one that is there. A value that the
  zip does not hold is no part of the solution: it stays with an upgrade and goes with its definition. As
  recorded for `ImportSolution`, a value for a `schemaname` that nobody has answers 400 `0x80072032`, a value without
  `schemaname` 405 `0x8004023b`, and nothing is imported. A connection reference that nobody has and a row of another table
  are ignored. A connection reference without its name is refused with 400 (a local choice).
- An export has the changed names, collection names and descriptions of a table, also of a standard table.
- Model-driven apps come from selected Solution sources or imported archives and share the API store: app, form and view
  edits, sitemap association, membership and deletion tombstones survive restart and export/re-import.
- Limits: a zip is bounded to 128 MiB compressed, 256 MiB uncompressed and 10,000 entries; the files of the
  imports, which are kept for later exports, to 256 imports and 256 MiB. The files of a former import go once the next
  import of the same solution has everything that they have. An import runs no script, assembly, control or workflow XAML;
  it keeps them and an export writes them again. An imported custom API adds no `customapi` row. `PublishWorkflows` does not activate imported workflows;
  it decides the state of plug-in steps only. Export-settings flags are not modelled.
- The rows of a Solution source have `ismanaged` as those of an import have it: true when a managed solution among the
  sources has the component, else false. This goes for forms, views, web resources, apps, site maps, processes, plug-in
  registrations, custom APIs, duplicate rules, environment variables with their values and connection references, and
  for `IsManaged` of a global choice. You can still change and delete the rows of a managed source. The tables,
  columns, keys and relationships of a managed source still answer `IsManaged` false.
- An import adds the plug-in assemblies, types, steps and images of the zip as rows, as a Solution source does. The
  enabled steps then [run](dataverse-plugins.md#uploaded-assemblies-run-by-default) when they are called.
  [`PublishWorkflows` decides](dataverse-plugins.md#plug-in-steps-of-an-import) which steps are enabled. An assembly in
  another isolation than Sandbox or above 16 MB is refused with the answer of an upload, and nothing is imported (a
  local choice; the answer of an import is outside the purpose of a local development tool and not recorded).
- `ImportSolution` and `ImportSolutionAsync` refuse a custom API whose plug-in type is neither in the organization nor in
  the zip, and leave nothing behind, as recorded: 400 `0x80040216` for an unknown export key, 404
  `0x80040217` for an unknown id, and 500 `0x80048033` when `solution.xml` lists the type in `MissingDependencies`. An
  asynchronous import ends Failed (31) with the same code and text. Its `message` leaves out the fault detail Dataverse
  adds. Other entries of `MissingDependencies` are not checked.
  Nothing is refused when this or an earlier zip holds a plug-in package, whose types the zip does not list.

#### Uninstalling a managed solution

**Uninstalling a managed solution deletes its components, and its tables and columns with their data.** This also covers
components that you had before: the import of a managed solution takes over every unmanaged component of the same name or
id. It replaces its values, also with `OverwriteUnmanagedCustomizations` false, and `ismanaged` becomes true. The uninstall
then deletes it, although an unmanaged solution has it too. That solution stays, without the component. Make a copy of the
state before you try this with data that you need.

- Recorded in Dataverse: a column security profile with its permissions and assignments, a role, a web resource, a view, a
  column, a global choice (an option that you added stays until the uninstall), and an environment variable with its value.
- The same rule in Mirage, not recorded: whole tables, alternate keys, relationships, forms, workflows, apps, site maps,
  connection references and masking rules. An upgrade follows it too: it deletes what the new version no longer has.
- A component stays while another managed solution has it. What the platform itself has stays too, such as the table
  `account` and its own columns.
- A table is taken over only when `solution.xml` lists it with all its parts (`behavior="0"`). A ZIP also names a table for a
  view, a form or a column of it: with `behavior="1"` or `"2"`, or without a root component. Such a table stays unmanaged,
  with its rows, its key and its primary name (recorded for `behavior="2"`).
- Columns, keys, relationships and choices that a ZIP lists without a root component for their table, or for the choice, stay
  too. This is Mirage's own safeguard.
- A view, form, app, web resource, process, site map, connection reference or environment variable that stays keeps what
  you changed in it since the import. One that you did not change gets the definition of the layer below. This follows
  the [documented layers](https://learn.microsoft.com/power-platform/alm/removing-dependencies) and is not recorded. An
  environment variable that a Solution source defines gets the default and value of its files again.
- A component that a configured Solution source defines cannot go while its files are there. It gets the definition of the
  source back (a role or profile at the next start at the latest), and a column loses its data. A whole table of a source keeps its rows. Dataverse has no sources, so this is
  a rule of Mirage.

`RetrieveDependenciesForUninstall` lists what blocks an uninstall. After `UninstallSolutionAsync` the `message` of the job
says how many components were deleted, and which tables and columns with their data. This text is Mirage's own.

#### Components that a request adds

A create or update that names an unmanaged solution in `MSCRM.SolutionUniqueName` adds what it writes to that solution,
and `ExportSolution` then writes it. The Organization Service takes the same name as the `SolutionUniqueName` parameter
of `Create`, `Update`, `Upsert`, the table, column, relationship and choice requests, `CopySystemForm` and the role
privilege requests. The service of a .NET plug-in takes it on `Create`, `Update` and `Upsert`.
`InsertOptionValue`, `UpdateOptionValue`, `InsertStatusValue` and `OrderOption` take it as their own parameter.

- These join: tables, columns, choices, relationships, web resources, forms, views, workflows and cloud flows, app
  modules, site maps, plug-in assemblies and steps, environment variable definitions and values, connection references,
  custom APIs with their parameters and response properties, roles, column security profiles, masking rules and their
  links. A plug-in type is written with its assembly, and a step image with its step.
- A managed solution is ignored. A name that no solution has refuses every create and update, also of an ordinary row:
  404 `0x80040217` "The given solution unique name (NoSuch) is not valid". Nothing is stored. An ordinary row with the name
  of an existing solution is stored and adds no component.
- A deleted part leaves every solution at once, without a publish. The setting of an app, the value of an environment
  variable and the parameters of a custom API go with it. The site map of a deleted app stays, and so does the table that
  came with a deleted view. A DELETE does not check the solution name in its header.
- Each part has a `solutioncomponent` row of its own, with `rootcomponentbehavior` 0. An app module also adds one of type
  `AppSetting`; Mirage has no setting row behind it. A form has no `rootcomponentbehavior`. The Default solution lists all
  parts but the columns, views and forms of a table.
- A column of a table that is not in the solution brings that table with only this column (behavior 1). A view brings its
  table too, with behavior 1.
- A table that is in the solution with all its parts (behavior 0) has the only row: the rows of its columns, views and forms
  go when it is added, and a later column, view or form of it gets none. The export has one root component for the table and
  holds all of them. This is recorded for `AddSolutionComponent`; an import follows the same rule. `RemoveSolutionComponent`
  of the table takes its parts along. An uninstall and an upgrade remove the parts that the managed solution brought.
  Relationships and keys keep rows of their own. These are not recorded, and neither is `AddSolutionComponent` of a single
  column of such a table: Mirage answers with the id of the table's row.
- `<RootComponents>` in `solution.xml` names a web resource (61), a site map (62) and an app (80) by `schemaName`, a
  plug-in assembly by its id and full name, and roles (20), column security profiles (70), forms, flows and steps by `id`.
  A view, an environment variable definition or value, a custom API and its parts, a connection reference, a masking rule
  and its link have no line there. An import still reads such lines.
- An app has its line and its `<AppModule>` only when it is published, with `PublishXml` or `PublishAllXml`.
- A description, label or other text that you empty is written empty, so an import does not bring the former text back.
  A text that was never set adds no element. Where an app, form, view or workflow has its description in an export is
  not recorded: Mirage writes `<Descriptions>`.
- Descriptions of web resources, forms, views, apps, processes, plug-in assemblies, steps and connection references are
  read from a Solution source at each start. `ImportSolution` reads the ones of web resources, forms, views, apps and
  processes. An unmanaged ZIP wins over a change; a ZIP without the element leaves the description as it is. A source brings the
  processes of its `Workflows/*.data.xml` files and the ones that only `customizations.xml` holds, as in a Solution ZIP.
  Where both hold a process, its own file counts.
- You can change a row that comes from a source: a web resource, form, view, app, site map, process, plug-in assembly,
  type, step, step image or connection reference. Your value stays at a start, column by column, until the source changes
  that column. Then the source wins, and your other changes stay. A column that you did not change always follows the
  source, also while Mirage runs. The content of a web resource follows its file. A change of an app, view or form
  that waits for a publish counts from its publish on. A deleted web resource, form, view, app or process stays deleted,
  also when the source changes it later. A [reset](bootstrap-and-sources.md) brings it back.
- A deleted process does not run: a cloud flow leaves the list of flows, and its trigger, schedule and HTTP address no
  longer start it. `ExportSolution` leaves the process, its file and its root component out. `ImportSolution` with
  the process brings it back. A process whose row is missing for another reason, such as a preset or an imported state,
  comes from its source at the next start.
- Some columns go together: the state with its status, the message with its filter, the handler with its plug-in type, and
  the content of an assembly with its version, culture and key. A changed step or classic workflow runs with its changed
  values. A cloud flow follows a changed state, but its steps always run from the JSON file of the source, also when you
  change `clientdata`.
- This is a rule of Mirage: Dataverse has no sources. A reload counts as a start. A
  [reset](bootstrap-and-sources.md) puts the source's values back. Rows that were there before their source, such as
  those of a data pack, do not say what the source said before. At the first start with the source, a changed web
  resource, form, view or app stays; for the other kinds the source wins, except where it leaves a column empty.
- A site map can be created without a source that has one: its table is a [standard table](#standard-tables).
- Component types above 10000 differ between organizations: custom APIs with their parts, connection references and app
  settings. `solutioncomponentdefinitions` gives the `solutioncomponenttype` for each `name`. The numbers in Mirage are its
  own, so a client must read them from there. Only the name `AppSetting` is recorded; Mirage names the others after the
  schema name of their table.
- The places of these files follow recorded exports: `customapis/<name>/`,
  `environmentvariabledefinitions/<name>/` with `environmentvariablevalues.json`, and `maskingrules/<name>/`. Web resources,
  apps, site maps, connection references, forms, views, flows, plug-in assemblies and steps are recorded too. The secure
  configuration of a step and the connection of a connection reference are not exported.

### Custom APIs

Custom APIs come from the Solution's `customapi` rows. Unbound, entity-bound and collection-bound functions answer GET,
actions POST. A custom API that names no implementation answers the defaults of its response properties. A trusted pack
can supply a handler ([custom API handlers](../../docs/project-extensions.md#custom-api-handlers)); a Dataverse Function
or an uploaded or trusted plug-in can be the main operation
([plug-ins](dataverse-plugins.md#custom-apis-and-dataverse-functions)). `plugintypeid` in `customapi.xml` names that
plug-in; when nothing local can run it, a call answers 501.

The Web API has no `EntityReference`. An output of that type answers the row it names with only its key column. The row
is not looked up, so an id without a row answers the same. This holds for a custom API and a custom process action:

| Outputs                                 | Answer                                                                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Only the reference                      | 200, `{"@odata.context":"…/$metadata#x_rows/$entity","x_rowid":"<id>"}`                                                               |
| Only the reference, no table declared   | The same, with `"@odata.type":"#Microsoft.Dynamics.CRM.x_row"` before the key                                                         |
| Only the reference, without a value     | 204 without a body                                                                                                                    |
| The reference `Row` and a string `Text` | 200, `{"@odata.context":"…#Microsoft.Dynamics.CRM.x_NameResponse","Text":"…","Row":{"x_rowid":"<id>"}}`; `"Row":null` without a value |

With `odata.metadata=full`, a lone reference also has `@odata.type`, `@odata.id` and `@odata.editLink`, both without the
service root, and the type of its key. A reference beside another output answers 500 `0x0` "Unable to cast object of type
'Microsoft.OData.Edm.EdmUnknownEntitySet' to type 'Microsoft.OData.Edm.IEdmEntitySet'.", as Dataverse does. The
operation has run by then.

The response has no `id`, `logical_name` or `name`. Read the key column, for example `body.x_rowid`; a flow reads
`outputs('<action>')?['body/x_rowid']`. SOAP and the SDK answer an `EntityReference` under the output's name.

An `Entity` or `EntityCollection` output answers rows as a read writes them (recorded 2026-12-24, two runs):

| Outputs                              | Answer                                                                                                                                                                     |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only an entity                       | 200, `{"@odata.context":"…/$metadata#x_rows/$entity", …}` with the columns that the plug-in set; `@odata.type` with the table when the output declares none or another one |
| Only a collection                    | 200, `{"@odata.context":"…/$metadata#x_rows","value":[…]}`, each row with its `@odata.type`                                                                                |
| An entity `Item` and a string `Text` | 200, `{"@odata.context":"…#Microsoft.Dynamics.CRM.x_NameResponse","Text":"…","Item":{…}}`                                                                                  |
| `new Entity()` without a table       | The set `expando` in the context, and the type of each decimal, date, id and list in front of it. A null is left out                                                       |
| Only one of them, without a value    | 204 without a body; beside other outputs an entity is `null`, and a collection or string array `[]`                                                                        |

- A lookup is `_x_parentid_value`, not an object. A date keeps its milliseconds. A column that the table does not have is
  left out.
- `Entity.Id` alone is not in the answer. Set the id column too (`row["x_rowid"] = row.Id`) when a caller needs it.
- Beside other outputs, an entity of another table than the declared one answers 400 `0x80060888` "… is not compatible with
  the element type …". Mirage keeps what the operation did; what Dataverse does with it is not recorded.
- With `odata.metadata=full`, a lone entity or a row of a lone collection needs its id column, else the answer is 400
  `0x80060888`. A row beside other outputs answers 500 `0x0`.
- Server logic (`InvokeCustomApi`), a flow action and the handler of a pack give the same rows. That is not recorded.

A background operation (`Prefer: respond-async`) keeps every output under its name, in the order of the outputs, a lone
one too. The status monitor and the column `outputparameters` hold the same value (recorded 2026-12-23, two runs):

| Output                             | Stored value                                                                                    |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| A reference, table declared or not | `"Row":{"@odata.type":"#Microsoft.Dynamics.CRM.x_row","x_rowid":"<id>"}`                        |
| An entity                          | `"Item":{"@odata.type":"#Microsoft.Dynamics.CRM.x_row","x_name":"…"}`, its type and its columns |
| Without a value                    | `"Row":null`                                                                                    |

A lone entity follows the same rule, but was recorded only beside other outputs. An entity collection was not recorded.

### Add-on messages

Messages of other Power Platform services are registered with their platform signatures and are stand-ins: a trusted
pack's `dataverseMessages` handler for the message name wins, then a local store-backed behaviour where one exists,
else the default refusal.

These answers are as recorded on 2026-12-23 (two runs) in an organization without the sales apps:

- A missing required parameter is refused before the message runs, with 400 `0x80048d19` and one text for all messages.
- A bound message on a row that does not exist answers in one of these ways:

  | Message                                                                                                                                                                                                          | Answer                                                        |
  | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
  | AI models, bots, `GetPublicKey`, `LeaveGroup`, `InitializeModernFlowFromAsyncWorkflow` and others                                                                                                                | 404 `0x80040217`                                              |
  | `CancelAllCloudFlowRuns`, `CancelDesktopFlowRun`, `DeleteFlowMachineGroup`, `Dequeue`, `RestartHostedMachine`, `TriggerDesktopFlowRunCallback`, `AddRequiredUIElementCollectionComponentsToSolutions` and others | 404 `0x80048d02`, a JSON text with `RecordNotFound`           |
  | `UpdateFlowMachineNetwork`                                                                                                                                                                                       | 404 `0x80048d02`, the same JSON with the text of `0x80040217` |
  | `RotateGroupKey`                                                                                                                                                                                                 | 500 `0x80048d0a`, a JSON text with `CdsError`                 |
  | `ClearWorkQueue`                                                                                                                                                                                                 | 200 with `isDeletionGoingAsync` false                         |
  | `ComputeSlaWorkQueueItem`, `AddRequiredDesktopFlowComponentsToSolutions`                                                                                                                                         | 204                                                           |

- `WinQuote`, `ConvertQuoteToSalesOrder`, `ConvertSalesOrderToInvoice`, `GenerateQuoteFromOpportunity`,
  `CalculateActualValueOpportunity` and `QualifyLead` answer 404 `0x80060888` "Resource not found for the segment
  '<name>'." when the project has no table for them and no pack handler. `CreateProcessWithWfomJson`,
  `RetrieveProcessWithWfomJson` and `UpdateProcessWithWfomJson` always do, unless a pack handler answers. `$metadata`
  declares none of them then.
- Blank and unknown values get the refusal of the message itself, such as "Text can not be empty".

Not recorded, so a local choice: calls that would create, start or change something in a connected service, and calls on
rows that exist. They keep the answers below. A feature that Mirage does not have answers 400 `0x80061113`, and a
message for internal use 501. The live organization gave neither answer. `RefreshRpaLicensingCapacity`, and
`DisconnectFromGit` without a solution, were not sent, because they act on the whole organization. `CardGetFullJson` was
recorded only for a card that does not exist: 400 `0x80040224`, because the service cannot load its library. The end of
that text and the stack trace in the text of `AISummarizeRecord` are left out.

- AI Builder, AI functions and Copilot (`Predict` and others): no model runs. A call that needs none answers as recorded,
  any other is refused with 403 `0x80048d06` unless a pack handler answers; see [service fixtures](service-fixtures.md).
- Power Automate work queues (`EnqueueWorkQueueItem`, `Dequeue`, `ClearWorkQueue` and others): store-backed. `Dequeue`
  serves the lowest `priority` number first, 200 for an item without one, and answers 204 for an empty queue.
  `EnqueueWorkQueueItem` answers `workQueueItemRecord` null unless `returnCreated` is true. An `expando` as the item of
  `AddWorkQueueItemProcessingHistoryEntry` answers 400 `0x80040224`; send a `workqueueitem`.
- Git source control (`ConnectToGit`, `CommitToGit`, `PullChangesFromGit` and others): against the local directory in
  `gitRemoteDirectory`, without network or a git binary.
  A solution that does not exist answers 404 `0x80040217` "The given solution unique name (<name>) is not valid"; only
  `ExportSolutionFromGit` and `ExportSolutionFromGitAsync` answer 400 `0x80040216`. `ValidateSourceControlConnection`
  answers `IsValid` true without a connection.
- `RunDesktopFlow` stores the handler's outputs as the file of `flowsession.outputs`; read them with
  `flowsessions(<id>)/outputs/$value`, as
  [Learn](https://learn.microsoft.com/power-automate/developer/desktop-flow-public-apis) describes. A run whose outputs
  cannot be stored ends as Failed. `SaveAsDesktopFlow` and `SaveAsDesktopFlowModule` give the copy files of its own.
- `ExportRetainedData` stores its workbook as a file; read it with `retaineddataexcels(<id>)/excelcontent/$value`. The
  FetchXML must name `datasource="retained"`, else the answer is 400 `0x80040265` "Only FetchXml with datasource
  retained, i.e retained data is allowed for export.". A state without retained rows (`dataverse.retained`) has no
  retention store: the export then answers 400 `0x80040265` and a read with `datasource="retained"` 400 `0x80097528`,
  both "Insights store database is not provisioned for this organization.".
- Power Automate desktop flows, Copilot Studio bots, Dynamics 365 application messages, feature controls and
  ALM/analytics probes: partly store-backed; the rest answer a feature-not-enabled or internal-only refusal.
- Dynamics 365 Sales conversions, store-backed over the tables the project defines: `WinQuote` (an active quote
  becomes Won with a `quoteclose` activity; Status -1 is the state's default status), `ConvertQuoteToSalesOrder` (an
  active or won quote), `ConvertSalesOrderToInvoice` and `GenerateQuoteFromOpportunity` (an open opportunity) create
  the new record from every column both tables have, copy the line items and link the new record to its source;
  `CalculateActualValueOpportunity` (a won opportunity) answers the sum of its products' extended amounts, else its
  estimated value, and writes it to `actualvalue`. The copied columns, the state checks' texts and the written value
  are local choices.
- `QualifyLead`, bound to a lead
  ([Learn](https://learn.microsoft.com/dotnet/api/microsoft.crm.sdk.messages.qualifyleadrequest)): an open lead becomes
  Qualified (state 1) with `Status` (-1 is the state's default status; a status of another state is refused) and, as
  `CreateAccount`, `CreateContact` and `CreateOpportunity` ask, gets an account, a contact and an opportunity whose
  `originatingleadid` is the lead. With both an account and a contact, the account is the contact's parent customer
  and the contact the account's primary contact. The opportunity takes `OpportunityCurrencyId`, `SourceCampaignId`
  and `OpportunityCustomerId` (else the new account, else the new contact), and the lead's
  `qualifyingopportunityid`. The answer is the created records' references as a
  `Collection(Microsoft.Dynamics.CRM.crmbaseentity)`. A closed lead is refused. Local choices: the copied columns
  (every column the new table also has, the account name from `companyname`, the opportunity name from `subject`), no
  account for a lead without a company name, no duplicate detection and the refusal texts. An organization without a
  lead table gets an insert-only stand-in (entity set `leads`, key `leadid`, the columns QualifyLead uses and the
  documented lead states and status reasons), so `$metadata` declares the bound type. The message exists there once the
  stand-in has a row.

### Scheduling

`Book`, `Reschedule`, `Validate`, `AddRecurrence`, `CreateInstance`, `CreateException`, `DeleteOpenInstances`,
`QuerySchedule`, `Search` and `ExpandCalendar` work on the stored appointments, series and calendars.

These answers are as recorded on an organization without the Dynamics 365 scheduling apps:

- `Book` answers `ValidationSuccess` true, the ID and a null `TraceInfo`. An appointment without times is refused with
  400 `0x80040275`, one that ends before it starts with 400 `0x80040203`. Without an end it ends at its start.
- `Book`, `Reschedule` and `Validate` find no conflicts, not even for a required, optional or organizing attendee who is
  busy at that time. `TraceInfo` is null, and in `Validate` an object with an empty `ErrorInfoList`.
- `Reschedule` of an appointment stores what the `Target` names; a time that is not sent stays. An end before the start
  answers 400 `0x80040203`, and a missing row 404 `0x80040217`.
- `Validate` reads the time of an appointment from the request, not from the stored row. It answers 400 `0x80040203`
  without `activityid` or `scheduledstart`, or with an end before the start, and 400 `0x80040800` for an empty list and
  for a table other than appointments and series.
- `Reschedule` of a series with new times or a new pattern makes its instances again, with new IDs:
  - When the whole series lies ahead, every instance is deleted, moved, completed and canceled ones too.
  - When the series has begun, its finished instances keep their ID, times and state and move to a second series, which
    is canceled. Every other instance is deleted. The original series then gets instances from its first day, past days
    included.
- `Reschedule` of a series with only a new subject or other text writes it to the series and its plain instances. An
  exception, such as an instance that was moved on its own, keeps its own.
- `DeleteOpenInstances` keeps an instance only when it ends at or before `SeriesEndDate` and deletes every other one,
  whatever its state. `StateOfPastInstances` 1 completes the open and Busy instances that stay, 2 cancels them, and any
  other number leaves them as they are. The series is canceled, and its `effectiveenddate` is the end of the last
  instance that stays.
- A new series gets instances at once: its first `recurrenceexpansionsynchcreatemax` occurrences (15), counted from
  `pastexpansionwindow` months ago (3). A system job makes the others, up to the first occurrence at or after
  `futureexpansionwindow` months ahead (12). The numbers in brackets apply when the organization row has none.
- `expansionstatecode` of the series is 0 while instances are still to be made, 2 when all exist and 1 when a series goes
  on after the window.
- `CreateInstance` makes the next `Count` instances (1 to 15). `SeriesCanBeExpanded` is false when the window is full.
  It is refused for:

  | Case                       | Answer           |
  | -------------------------- | ---------------- |
  | `Count` 0                  | 400 `0x80040216` |
  | `Count` below 0 or over 15 | 400 `0x80040203` |
  | All instances exist        | 400 `0x8004e10b` |
  | A canceled series          | 405 `0x8004023b` |
  | No such series             | 404 `0x80040217` |

- A deleted instance, by `DELETE` or by `CreateException` with `IsDeleted` true, leaves its start in the series'
  `deletedexceptionslist` and is not made again. Deleting it a second time with `CreateException` answers 400
  `0x8004e106`. `Reschedule` with new times makes all instances again, the deleted one too, and keeps the mark.
- `Reschedule` of a canceled series with new times answers 200 and makes its first 15 instances again, all canceled
  (2/4); the series stays canceled. That is two of three recorded runs. The third answered 404 `0x80040217` for a system
  job; the cause is not known, so Mirage does not do that.
- `CreateException` finds the instance by the `seriesid` of the `Target` and `OriginalStartDate`, and answers its `id`.
  With `IsDeleted` false the instance takes the columns of the `Target` and becomes an exception
  (`instancetypecode` 3); a time that is not sent stays. A date without an occurrence answers 500 `0x8004e109`.

These rules are local choices, because the platform's answers are not recorded:

- A person is busy at each open or scheduled appointment and series that names them as attendee, organizer or resource.
  The owner and the regarding record of an appointment do not attend it. A series is checked at its first occurrence.
- An organization with the `commitment` table (the scheduling apps) has conflicts: `Book` and `Reschedule` then answer
  200 with `ValidationSuccess` false and write nothing, and `Validate` reports them. The recording was made without these
  apps, where there is no `commitment` and no `equipment` table and so no resource to be busy.
- `Book` and `Reschedule` read the `Target`: its columns, its times and its parties (`appointment_activity_parties`).
  `Book` with an ID in use answers 412. Over SOAP the parties are the SDK's party lists (`requiredattendees`,
  `optionalattendees`, `organizer`, `resources`); a list replaces the parties of its own type only.
- The recorded series were created with `POST recurringappointmentmasters`. A series that `Book`, `AddRecurrence` or
  `Reschedule` writes gets its instances by the same rule.
- The job is named `Recurring Series Expansion` and has `operationtype` 35. Its row was not read in the recording.
- `CreateException` for an occurrence that the job has not reached yet makes the instance first. It also takes the
  `activityid` of an instance in the `Target` instead of `seriesid`.
- A message changes only rows its caller could change directly. One refused instance leaves the whole series unchanged.
- A plug-in cannot send the messages that write (`Book`, `Reschedule`, `AddRecurrence`, `CreateInstance`,
  `CreateException`, `DeleteOpenInstances`) through `IOrganizationService.Execute`; the call answers 501.
- Calendar rules repeat daily or weekly. Their hours follow the clock of the rule's time zone, and a night shift that
  began before the requested window is included.

### Queues and email

- A record has one active queue item. `AddToQueue` moves it to the destination queue and answers the same `QueueItemId`
  each time, with or without `SourceQueue`. A source queue that does not hold the record answers 400 `0x80040524` and
  moves nothing. `AddToQueueRequest` (`DestinationQueueId`, `SourceQueueId`) answers the same over SOAP and in plug-ins.
  Creating a second `queueitem` for the record answers 400 `0x80040526`. A received email may be in
  several queues, once in each, as [Learn](https://learn.microsoft.com/dotnet/api/microsoft.crm.sdk.messages.addtoqueuerequest)
  describes.
- The `subject` and `description` of a completed, canceled or sent email cannot be changed (405 `0x8004023b`). Other
  columns can, the email can be deleted, and after it is reopened its text can be changed again.
- `SendEmail` with `IssueSend` false completes the email as Sent and sets `senton`. An email that is already sent stays
  as it is.
- `SendEmail` ends the subject with the `TrackingToken` of the request, any text, and stores its first 50 characters in
  `trackingtoken`. A subject that already ends with the token stays. Without a token, with null or an empty text, and for
  an email without a subject, it makes a new one, `CRM:` and seven digits: `Your order CRM:0000001`. The response's
  `Subject` holds it too. A long subject is cut, so that subject, space and token have 255 characters. The tokens are
  recorded with `IssueSend` false; `IssueSend` true follows them. The number the service starts at is its own, so Mirage
  starts at 1.
- The service was seen to refuse an email whose recipient is a queue without an address. That was recorded only once, so
  Mirage sends it.
- A Web API read that selects the `description` of an email also answers `isunsafe` and `safedescription`, the
  description inside an HTML document. For a description with markup `safedescription` is null, because Mirage does not
  reproduce the service's sanitizer.

### Duplicate detection

Rules come from `duplicaterule` rows and their `duplicaterulecondition` rows (a condition names its rule through
`regardingobjectid@odata.bind`); only published rules apply. Create and update are checked only when the request sends
`MSCRM.SuppressDuplicateDetection: false`, and only while `isduplicatedetectionenabled` is on. A duplicate answers 412
`0x80040333`. Rule operators `0` to `6` are supported (exact match, same first or last characters, same date, same date
and time, picklist label and value); matching ignores case unless the rule sets `iscasesensitive`.
`PublishDuplicateRule` (bound to the rule) and `UnpublishDuplicateRule` (unbound, `{ "DuplicateRuleId": "<id>" }`)
switch a rule on and off, `RetrieveDuplicates` returns the rows the published rules match for a `BusinessEntity`, and
`BulkDetectDuplicates` runs the rules as a system job over the rows its `Query` selects, a `QueryExpression` or a
`FetchExpression` read as the caller, and compares each with every row of the matching table.

### Auditing

The organization flag (the `auditing` key, or `PATCH /_sim/api/dataverse/environment` `{ "auditing": true }`) enables
auditing; tables and columns are audited by their own `IsAuditEnabled` flags. A table's flag comes from its Solution
`Entity.xml` (`<IsAuditEnabled>1</IsAuditEnabled>` on `<entity>`) or from an `EntityDefinitions` POST or PUT; a
column without a flag is audited. Tables imported from a Solution (columns in `fieldMetadata` only) are audited and
readable like any other. Writes through the portal and `/_sim/` are audited too, and so are:

- shares (`GrantAccess` 14, `ModifyAccess` 48, `RevokeAccess` 49) on an audited table;
- role assignments, from the user, team or role side: Assign Role To User 55, Remove Role From User 56, Assign Role To
  Team 53 and Remove Role From Team 54, recorded on the user or team whenever organization auditing is on;
- role privilege changes (`AddPrivilegesRole` 57, `RemovePrivilegeRole` 58, `ReplacePrivilegesRole` 59), recorded on
  the role when the `role` table is audited (a Solution `Entity.xml` for `Role` with `IsAuditEnabled` 1).

- `RetrieveRecordChangeHistory(Target=@t)?@t={"@odata.id":"<set>(<id>)"}` answers `AuditDetailCollection`, newest
  first; `RetrieveAttributeChangeHistory(Target=@t,AttributeLogicalName='<column>')` keeps the entries that changed
  that column (an unknown column answers 400 `0x80041103` "Invalid Attribute Specified");
  `audits(<id>)/Microsoft.Dynamics.CRM.RetrieveAuditDetails()` answers one `AuditDetail` with `OldValue` and
  `NewValue`. They need `prvReadRecordAuditHistory` and `prvReadAuditSummary`.
- `DeleteRecordChangeHistory` (needs `prvDeleteRecordChangeHistory`) takes `Target` as `{ "@odata.id": "<set>(<id>)" }`
  or as a typed reference `{ "@odata.type": "Microsoft.Dynamics.CRM.<table>", "<primary id>": "<id>" }` and answers
  `DeletedEntriesCount`; any other `Target` answers 400 "Target must be an entity reference.". `DeleteAuditData`
  (`EndDate` required) deletes the rows created before it.
- `GetAuditStorageDetails` answers synthetic sizes (the JSON length of the rows per table, `ObjectTypeCode` 0) and
  `RetrieveAuditPartitionList()` one placeholder partition, or none while there are no audit rows.

### Async operations

- `BulkDelete` (`prvBulkDelete`, System Administrator only) queues a system job and returns its `JobId`. The job runs
  later as the submitter through the record handlers; an empty `QuerySet` answers 400. `StartDateTime` is kept in
  whole seconds as the job's `postponeuntil` and the operation row's `nextrun`, also when it is now or past; a later
  one keeps both rows Suspended (1) / Waiting (10) until that time, then Ready, and the operation row reports the
  job's `statecode` and `statuscode` throughout. Each run writes a
  `bulkdeleteoperation` row and two `bulkdeletefailure` rows per row it could not delete: one with the row's own error
  number and `1 record(s) failed to be deleted. Error: <message>`, one with `-2147187659` and the platform's "One or
  more records consistently failed to be deleted" text; `failurecount` counts the row once. Jobs resume after a restart.
  A row that several queries or a link select more than once is one target, counted once, for the first query. A row
  that the cascade of an earlier delete removed counts as a success when the same query found it, and is not counted
  by a later query of the job; it is never a failure, as recorded.
- A bulk delete recurs by days only (recorded 2026-12-22, two runs). `RecurrencePattern` takes `FREQ=DAILY` with an
  optional `INTERVAL` and `COUNT`, or nothing. `FREQ` `MINUTELY`, `HOURLY`, `WEEKLY`, `MONTHLY` and `YEARLY` answer
  400 `0x8004d2a0` ("Bulk Delete and Duplicate Detection recurrence must be specified as daily."). Another rule part
  such as `UNTIL` or `BYMONTHDAY`, a part name in lower case, `BYDAY`, a missing or unknown `FREQ` and an `INTERVAL`
  outside 1 to 2147483647 answer 400 `0x80040246` with the recorded text. Runs that were missed are skipped: a daily
  job from 20 December that runs on 22 December runs next on 23 December. `BulkDetectDuplicates` ignores its
  `RecurrencePattern` and runs once.
- Each run of a recurring bulk delete is a system job of its own, which ends Completed (3/30) with the counts and the
  failures of that run. The job that `BulkDelete` answered goes on (recorded 2026-12-23, two runs):

  | Pattern                    | The job after a run                                                                       |
  | -------------------------- | ----------------------------------------------------------------------------------------- |
  | Without `COUNT`            | Waiting (1/10); `postponeuntil` is the next date from the start of the pattern            |
  | `COUNT`, more runs to come | In Progress (2/20) without a new date; a new `postponeuntil` is stored and starts nothing |
  | `COUNT`, the last run      | Completed (3/30); the pattern and `postponeuntil` stay                                    |

  A cancel of a job that its `COUNT` holds In Progress is 204 and leaves it Canceling (2/22); a waiting job (1/10) is
  Canceled (3/32) at once. A job at 2/22 refuses a pause with 400 `0x80044167`, a second cancel with 400 `0x80044165`
  and a delete, also after its pattern was cleared, with 400 `0x8004416a` (recorded 2026-12-24, seen on one or two
  jobs). Other refused state changes are not recorded; they answer the code that Learn gives for the target state:
  `0x80044166` for Ready, `0x80044167` for Suspended, `0x80044165` for Completed and `0x80044162` for Locked. Whether
  the next run of a job with a `COUNT` comes on the natural day was not recorded, because the recording did not last a
  day; here it does, and the job is Completed after as many runs as `COUNT` says. It does not run again once it is
  canceled or its pattern is cleared.

  A pause (1/10) of a waiting recurring job is 204; the state, the dates and the pattern stay. A resume (0/0) starts
  the job at once, although its date is still to come; after the run it waits for the next date of its pattern, not
  for a date that was set by hand, or stays In Progress with a `COUNT` (recorded 2026-12-24, two jobs that had not run
  before; after the run one job each). Paused again while it waits, it does not change (one job).

  Not recorded, because no further jobs ran in the recorded environment: whether a paused job starts on its date, and
  a pause of a job at 2/20 or at 0/0. Here a paused job does not start until it is resumed, and a pause at 0/0 answers
  400 `0x80044167`. A job that its `COUNT` holds waits at once when it is paused (1/10), with its next date in
  `postponeuntil`; without its pattern the pause answers 400 `0x80044168`. A resume that also sends a new
  `postponeuntil` waits for that time. A bulk delete that does not recur follows the same rules; the recording covers
  daily ones only, and no other system job recurs here.

- A waiting bulk delete that recurs takes a PATCH of its schedule (recorded). `postponeuntil` is stored as sent and the
  job runs at that time. `recurrencepattern` with `recurrencestarttime` stores both and moves `postponeuntil` to the
  start; `recurrencestarttime` alone moves the job and clears the pattern, so it runs once more. `null` for
  `postponeuntil`, and `null` or an empty text for the pattern, change nothing. A pattern on a job without one answers
  400 `0x80044168`.
- The recurrence pattern of a bulk delete job decides whether the job can be deleted (recorded 2026-12-23 and 2026-12-24,
  two jobs each):

  | Job                                                  | `DELETE`                             |
  | ---------------------------------------------------- | ------------------------------------ |
  | Without a recurrence: waiting, completed or canceled | 204                                  |
  | With a pattern: waiting or running                   | 400 `0x8004416a`                     |
  | With a pattern: completed or canceled, however long  | 400 `0x80044f02`                     |
  | Waiting, after its pattern was cleared               | 400 `0x80044168`; 204 after a cancel |
  | Completed or canceled, after its pattern was cleared | 204                                  |

  To delete a recurring job, cancel it (`statecode` 3), send a PATCH with `recurrencestarttime` alone, which clears the
  pattern, and delete it. A bulk delete that names a job with a pattern skips it; whether it is counted as a failure
  was not recorded, and here it is not counted. The operation row of a waiting job can be deleted, and the job stays.

- A job row of a data pack can have an hourly, weekly, monthly or yearly pattern. Its date then moves month by month, is cut to the end of a short month and keeps the shorter day (31 January, 28 February, 28 March), as recorded
  for a yearly job. A next run after the year 9999 is not queued. Flow Recurrence triggers and the hourly rollup
  calculation have their own schedules, and none of these rules applies to them.
- `ParseImport`, `TransformImport` and `ImportRecordsImport` create rows from the CSV text of an `importfile`. Without an
  import map a header names its column by logical name, in any case. A lookup or owner column takes the id of a row; any
  other text needs a lookup or owner mapping. A header without a column is written to `importlog`; when no header has a
  column, every line counts as failed and no row is created (a local choice).
- A custom API call with `Prefer: respond-async` answers 202 and runs as a background operation; its status monitor is
  `GET` or `DELETE` on `/api/backgroundoperation/<id>`, outside `/api/data`.

### Workflows

- The Solution's `Workflows` folder seeds one `workflow` row per data file (classic XAML and cloud flow JSON) and an
  activation row (type 2) for each activated definition. A PATCH of only `statecode` (and `statuscode`) activates or
  deactivates. Other changes to an activated definition answer 400 `0x80045002`, any change to an activation row
  `0x80045003` and its deletion `0x80045004`; activating an automatic workflow without triggers answers `0x80045018`,
  and activating a Solution row whose `Type` is neither a definition (1) nor a template (3) `0x8004500D` ("Only
  workflow definition or draft workflow template can be published."). A Web API create with another `type` answers 400
  `0x8004431a` ("… The value 9 of 'type' on record of type 'workflow' is outside the valid range. Accepted Values:
  1,2,3"). A classic (category 0) definition created or updated through the Web API is accepted when its XAML is
  designer-shaped: the supported subset below, without a Postpone (other than the non-blocking one a designer Timeout wait
  holds) and with `xml:space="preserve"` on an empty
  RetrieveCurrentTime parameter list; any other XAML answers 400 `0x80045040` ("This workflow cannot be created, updated
  or published because it was created outside the Microsoft Dynamics 365 Web application. …"). Activation checks each
  lookup literal of the XAML: a row that does not exist answers 400 `0x80048455` ("Error: This workflow has errors and
  cannot be published. … ErrorMap Details: {CreateStep9: InvalidGuidReference ; ConditionBranchStep8: … ; WorkflowStep0:
  InvalidGuidReference}", the steps around the reference, innermost first).
- `POST workflows(<id>)/Microsoft.Dynamics.CRM.ExecuteWorkflow` with `{ "EntityId": "<id>" }` returns the
  `asyncoperationid` of a job of type 10 (Workflow). A background classic run and every cloud flow run is that job; a
  real-time classic run executes inside the request and answers the empty id. Refusals (400): no `EntityId`
  `0x80040203`, a draft `0x80045047`, a classic workflow that is not on-demand `0x80045046`, a cloud flow that is not
  on-demand `0x80060479` or not Dataverse-triggered `0x80060476`.
- `POST workflows(<template id>)/Microsoft.Dynamics.CRM.CreateWorkflowFromTemplate` with `{ "WorkflowName": "…" }`
  copies a template (type 3) into a new draft definition; another row type answers 400 `0x80040203`.
- A run uses, in this order, a mode set in `/_sim/` (disabled, placeholder, mock), a trusted pack handler
  (`workflows: { '<workflowid or uniquename>': handler }`, see [project extensions](../../docs/project-extensions.md)),
  the definition's designer XAML when all of it is in the supported subset (`lib/classic-workflow-xaml.mjs`), or the
  placeholder: a background job ends Canceled with "Simulator: classic workflow XAML is not executed; register a trusted
  pack workflow handler or a mock." and both kinds record a `WORKFLOW_PLACEHOLDER` diagnostic.
- The XAML subset: condition sequences with if / else-if / default branches and Then/Else composites,
  EvaluateCondition (Equal, NotEqual, Null, NotNull, GreaterThan, GreaterEqual, LessThan, LessEqual, BeginsWith,
  EndsWith, Contains and their negations) and EvaluateLogicalCondition And/Or; values from CreateCrmType literals
  (Boolean, DateTime in ISO form, Decimal, Float, Integer, Money, OptionSetValue, EntityReference, Guid, String, null,
  with or without the trailing attribute type), an EntityReference whose row id is a variable, Add (a text join),
  RetrieveCurrentTime, SelectFirstNonNull and ConvertCrmXrmTypes; variables with defaults of their own type (GUID text,
  numbers, `[Nothing]`) in sequences, composites and `mxswa:Workflow.Variables`; GetEntityProperty from the primary
  row, N:1 related rows (`related_<lookup>#<table>`) and the row an argument of a process action names
  (`<argument>#<table>`), SetEntityProperty on created entities, UpdateEntity, CreateEntity and SetState; Assign of an
  output argument from a variable by `ToString()`, `CBool`, `CInt`, `CDate` or a `DirectCast` to `System.Decimal` or
  `Microsoft.Xrm.Sdk.EntityReference`; TerminateWorkflow is Stop workflow with Succeeded or Canceled, in the designer's form (the
  status in a one-argument exception, the message in `Reason="[DirectCast(…, System.String)]"`) or with the message in
  the exception. VB expressions are never evaluated beyond these literal forms, and XAML is bounded in length, element
  count and nesting. XAML outside the subset keeps the placeholder and also records `WORKFLOW_XAML_UNSUPPORTED` naming the
  first unsupported step.
- Mirage uses the explicit workflow owner when present. Ownerless definitions use the built-in SYSTEM user even when
  a data pack seeded staff users first. Calling-user and on-demand execution rules still apply.
- `AssignEntity` takes the target entity ID and an `Owner` variable containing a system user or team reference.
  It runs the Dataverse Assign message, including privilege checks and plug-in stages. `SendEmail` creates or updates
  the draft bound to `Entity` and sends it to the local email outbox as Pending Send. Both steps join the triggering
  transaction. No email leaves the simulator.
- With [uploaded assemblies](dataverse-plugins.md) enabled (`uploadedAssemblies: clr`), a custom
  `ActivityReference` can name a registered `System.Activities.CodeActivity` by assembly-qualified name. Mirage
  checks every reference before starting the workflow. Missing assembly content, an unmatched type or assembly
  identity, and `uploadedAssemblies: placeholder` leave the whole definition in placeholder mode with a diagnostic.
  Registration uses the same trusted bytes as a plug-in, including a matching DLL in `pluginAssemblyBuilds`. Only
  run assemblies you trust. The worker runs with your operating system privileges.
  - Keyed `InArgument` and `OutArgument` elements bind activity properties to workflow variables. Inputs also
    accept literal text. The worker supplies `IWorkflowContext`, `IOrganizationServiceFactory` and `ITracingService`.
    The interpreter never loads workflow XAML into the CLR. It executes each registered activity individually.
  - The first activity uses NuGet package `Microsoft.CrmSdk.Workflow` 9.0.2.60. The default Windows host gets
    `System.Activities` from .NET Framework. The [modern host](dataverse-plugins.md#choosing-the-plug-in-host) uses
    `UiPath.Workflow.Runtime` 6.0.3 on Windows, macOS and Linux. Mirage restores missing packages
    with a .NET 10+ SDK. For offline use, restore these versions in the NuGet global packages folder in advance.
  - These activity bindings and the local mail and assignment steps are local models.
- Hosted behaviour (observed on a hosted environment; replayed by
  `mirage/test/parity/cases/classic-workflow/hosted-f6.json`):
  - Real-time: the steps run after the operation, inside it. Stop Canceled refuses the write with 400 `0x80040265` and
    the Stop message, and a failing step with 400 `0x80040265` and the step's own message; either rolls back. A
    successful real-time run leaves no workflow log row.
  - Run-as: a real-time run that a write starts writes as the workflow owner with run-as owner; with run-as calling user
    it writes as the request's user, on behalf of the principal that called (an impersonating application,
    `createdonbehalfby`). An event-started background run writes as the owner whatever run-as says; `InitiatingUserId` in
    its custom activities is the user of the write. Its system job is owned by the workflow owner and created by SYSTEM.
  - Run-as on demand: an `ExecuteWorkflow` run, background or real-time, acts as the user who starts it, also when
    another user owns the workflow and when run-as says owner. The job of a background run is owned by the starting user
    and created by SYSTEM. When an application impersonates that user, only rows of a real-time run have
    `createdonbehalfby`. Recorded 2026-12-23, two runs, with a user that has Read on `workflow` and
    `prvWorkflowExecution`.
  - A calling-user run started by a portal write runs as the identity the portal writes as (Learn "Power Pages
    connectivity to a Microsoft Dataverse": the site's application user, an older site SYSTEM): under enhanced
    authorization the visitor's mapped user; in the standard model the observed application user
    (`observed.portalApplicationUserId`) when that user exists, else SYSTEM. It never falls back to the workflow owner:
    a calling-user run without a calling user fails.
  - Background: a run completes 3/30; Stop Succeeded 3/30 and Stop Canceled 3/32, without a message. A step that the
    platform refuses (a text longer than its column) does not complete the job: it stays 1/10 (Waiting) with error code
    -2147204303 (`0x80044331`), the step's message as `friendlymessage` and in a plug-in trace `message`, and wait-until
    9999-12-30. It is no pending work: Mirage does not run it again, `settle()` ends, and the trace shows its run as an
    error. The exception of a plug-in ends the job Failed (3/31) with -2147220891 (`0x80040265`) and the plug-in's text;
    only `InvalidPluginExecutionException` is recorded, another exception ends it too, with its own code (local model). In
    both cases the writes of earlier steps stay and those of the failing step are undone. A Resume of a waiting job runs the
    failing step again (local model): the failing designer step, else the innermost activity or condition evaluation
    that failed, never the steps before it.
  - Logs: one `workflowlog` row per executed designer step, `Step_<number>` with activity `<step>_step`: a condition
    when it is evaluated, a branch when the body it ran completed, any other step when it completed; status 2, message
    `''` for conditions, branches and Stop, null otherwise. While a run waits, its wait has status 5 and the conditions
    around it 1; they become 2 when it continues and 4 when the job is canceled. A failing step and the conditions around it get status 3,
    its error code and message; a Stop is logged status 2 even when it cancels.
- Waits (Learn: a wait condition pauses a background workflow until its criteria are met, and it starts again
  automatically; real-time workflows cannot use wait conditions). A ConditionSequence with `Wait` True holds wait
  branches: the first whose condition holds runs; when none holds the run suspends: the job is 1/10 with wait-until
  9999-12-30, the earlier writes commit, the steps run so far are logged. Only a later write of a column the wait's
  conditions read wakes it (hosted: a write of another column did not, and a condition on the current time did not
  wake when that time passed), inside the committing transaction; the run continues at the wait, which reads the
  record again and suspends once more when no branch holds. A write that comes while the run still holds the job is
  not lost: the job is woken once that run ends. A Web API Resume (`statecode` 0) runs it the same way; a Cancel ends
  it 3/32 with the `friendlymessage` "This system job was canceled as a result of a user action."; its error code and
  `message` stay. A new `postponeuntil` runs it at that time, and it waits again when no branch holds. A delete of the record wakes it and ends the job Canceled (local model). An on-demand run that suspends hands its
  system job to the same runner. Waiting jobs survive a restart. A suspended job (waiting, or stopped at a failed step)
  continues with the steps its run started with, also when the workflow was edited, deactivated or deleted meanwhile
  (hosted); a run that starts after the edit uses the new steps. A job that did not run yet ends Canceled ("The
  workflow definition is no longer available.") when the workflow was deleted. A real-time definition that waits is not interpreted
  ("A real-time workflow cannot use wait conditions or Postpone.").
- Timeout waits, as the process designer saves them and a hosted environment runs them: the branch condition
  "Process Timeout equals {Due}" or "{N Minutes After Due}" (RetrieveLastExecutionTime, the date column, an optional
  XrmTimeSpan offset added to it, an unset date read as never, the test `UtcNow >= due` and a non-blocking Postpone to
  the due time as the branch's Else). The job waits 1/10 with wait-until the due time (with its offset) and completes
  when that time comes; a parallel wait branch with a column condition waits until the earliest timeout, and a write of
  a column a branch reads still wakes it before then (Ready: the branch runs, job Succeeded; the timeout: Stop workflow
  Canceled, job 3/32). The Web API creates and activates these texts. A Yes/No condition value is the literal `"1"`.
- Postpone is a local model: every Postpone form was refused at Web API create on a hosted environment, so none was
  observed running.
  Postpone with `BlockExecution` True and `PostponeUntil` a DateTime variable suspends the run until that time on the
  runtime clock (`postponeuntil`); BlockExecution False, or a time already passed, does not suspend.
- Definitions (hosted): an active definition is neither edited (400 `0x80045002`) nor deleted (400 `0x8004500f`, "Cannot
  delete an active workflow definition."). Each activation creates a record of its own (type 2), which
  `_activeworkflowid_value` names; a deactivation sets it to 0/1 and it stays, also after the definition is deleted. A
  job's `_workflowactivationid_value` is the record it started with.
- Depth (hosted): a run that a request or a user started has Depth 1, a child workflow 2, and what a run writes is one
  deeper: a step below them sees 2 and 3. The job row and `IWorkflowContext` of a custom activity show the Depth of the
  run. One CorrelationId goes through jobs, children and nested steps. `MessageName` is the message that triggered the
  run, and ExecuteWorkflow in a child or on-demand run. A step on a write of a real-time workflow has the operation that
  started the workflow among its parents; below a background workflow it has none.
- Loops (hosted): a chain of real-time workflows and plug-ins ends at [Depth 12](dataverse-plugins.md#pipeline). The request
  is refused with 400 `0x80040265` and rolls back. Inside a background job Depth 16 is the last; the job that passes it
  ends Failed (3/31) with -2147204734 (`0x80044182`) and what earlier jobs wrote stays. The text is "This workflow job was
  canceled because the workflow that started it included an infinite loop. …".
  In a background loop of workflows without a plug-in, the job at Depth 16 ends Canceled (3/32) instead, without an
  `errorcode`, a message or `workflowlog` rows, and the writes of the 15 jobs before it stay (recorded 2026-12-23, two
  runs). Not recorded: a loop with a plug-in that ends at a write of the workflow. Mirage cancels that job too.
- ExecuteWorkflow answers 200 with the job for a background workflow and 204 for a real-time one (hosted).
- Interpreted runs write through the records pipeline as the run-as user, in one transaction under the depth limit. The
  first-branch choice when several wait branches hold, string comparison without case, and the Resume of a failed step
  are a local model.
- Handler and mock runs write one `workflowlog` row (a handler's `{ message }` is the
  job's and the log's `message`); a real-time failure with `syncworkflowlogonfailure` writes a `processsession` row. A
  failed real-time run, from a handler's error or a mock set to status 31, answers 400 `0x80040265` with its message
  (a handler's own Dataverse error keeps its code). A chain of handler or mock runs that start one another runs 16 times; the 17th is
  cancelled (job status 32, `errorcode` `0x80044182`, which the Web API returns as the signed integer -2147204734,
  "This workflow job was canceled because the workflow that started it included an infinite loop. …"). Background runs
  are committed jobs ([asynchronous steps](dataverse-plugins.md#asynchronous-steps-and-system-jobs)). The job of a
  succeeded background run is removed with its logs when the workflow has `asyncautodelete` ("Automatically delete
  completed workflow jobs"). Mirage removes it at once; the platform shows it as 3/30 first and removes it seconds to
  many minutes later, so a test must not rely on either. A failed, canceled or waiting job stays (hosted).
  Preflight lists active definitions as `classic-workflow:<workflowid>` requirements. A trusted handler
  (`resolution.by: 'pack'`) or interpreted XAML (`resolution.by: 'xaml'`) satisfies the requirement and is reported as
  registered. Placeholder, mock and disabled choices remain visible to a scenario that requires the workflow.

### Model-driven app customization

`RetrieveAppComponents`, `AddAppComponents`, `RemoveAppComponents` and `ValidateApp` expose app membership; additions
validate every source reference first and are idempotent. `InstantiateFilters` copies referenced system-view templates
into personal queries owned by the bound user. Reports expose their definition and categories; rendering is not
implemented.

### Elastic tables and search

Mirage returns at most 500 rows per elastic Web API page. Follow `@odata.nextLink` for the rest.
For ordinary collections, grouped results and saved views, Mirage keeps the initial page size in the link.
Web API `sql` queries keep their initial page size on both standard and elastic tables.
This local safeguard prevents gaps or duplicates if a client later changes or omits `odata.maxpagesize`.
When a client sends a page size, `Preference-Applied` reports the size Mirage used. For hosted
[Dataverse paging](https://learn.microsoft.com/power-apps/developer/data-platform/webapi/query/page-results),
send the same preference on every request.

Use one non-lookup column to sort. [Elastic tables lack composite indexes and lookup ordering](https://learn.microsoft.com/power-apps/maker/data-platform/create-edit-elastic-tables#elastic-tables-feature-support).
A composite `$orderby` returns HTTP 400 `0x80048d0b`, as observed on `flowruns`. Mirage models the same error for lookup
orders and for FetchXML orders that need a composite index. Collection `$expand` and FetchXML `link-entity` return
the same code with the message "Link entities are not supported".

Elastic records have partition-aware identity and expiry (`ttlinseconds`); the same primary id can exist in distinct
partitions, and bulk operations keep each target's partition. `ExecuteCosmosSqlQuery` evaluates a Cosmos SQL subset
locally and returns an `expando` result with scoped paging cookies; unsupported SQL fails explicitly. A table with a
secured column refuses every query, also for a System Administrator and also when the query names only other columns:
400 `0x8009724b` "ExecuteCosmosSqlQuery is not supported for entities with secured attributes." Read such a table with
`$select` and `$filter`.

Dataverse search actions and `/api/search/v1.0` and `v2.0` apply the caller's security and field security. Search is a
local token matcher: no distributed index, Lucene, fuzzy matching, boosting or proximity.

### Security messages and field security

- Privileges: `AddPrivilegesRole`, `RemovePrivilegeRole`, `ReplacePrivilegesRole`, `RetrieveRolePrivilegesRole`,
  `RetrieveUserPrivilegeByPrivilegeName`, `RetrieveUserPrivilegeByPrivilegeId`, `RetrieveUserSetOfPrivilegesByNames`,
  `RetrieveUserSetOfPrivilegesByIds`, `RetrieveTeamPrivileges`.
- Teams and hierarchy: `AddMembersTeam`, `RemoveMembersTeam`, `AddUserToRecordTeam`, `RemoveUserFromRecordTeam`,
  `SetBusinessSystemUser` ([what a move changes](#users-roles-and-privileges)), `SetParentSystemUser`, `RetrieveBusinessHierarchyBusinessUnit`. Access-team lifecycle is
  described in [Dataverse queries](dataverse-parity.md#access-team-membership).
- A message that changes a user, a team or a role needs write access to that row, as an ordinary update does. A caller
  gives or takes a role only with `prvAssignRole` (else 403 `0x80040220`) and only when it holds every privilege of that
  role at the same depth ([Assign a security role](https://learn.microsoft.com/power-platform/admin/assign-security-roles));
  otherwise the answer is 403 with code `0x80048d3b`, and the text names the attempted action and the missing privileges.
  Adding a member to a team with roles follows the second rule. Recorded 2026-12-23, two runs.
- A caller changes only privileges of a role that it holds itself; otherwise the answer is 403 with code `0x80048d3c`
  (recorded for `AddPrivilegesRole` and `RemovePrivilegeRole`). `AddPrivilegesRole` also needs `prvReadSolution` and
  `prvWriteSolution` (else 403 `0x80040220`) when the organization lists these privileges.
- Not recorded for these refusals: giving a role to another user (the caller gave roles to itself and to teams), more than
  one missing privilege (each tried role had one), `RemoveMembersTeam` on a team with other privileges, and
  `ReplacePrivilegesRole`. Mirage follows the same rules there. The action names `PreRemoveUserRoleChecks`,
  `PreRemoveMembersChecks`, `RemovePrivilege` and `ReplacePrivileges` in the text are named after the recorded ones.
- A business unit, account, contact or user cannot become its own ancestor: the answer is 400 with code `0x80041d21`,
  `0x80040507`, `0x8004050a` or `0x80041d25`, as recorded. A new account that names itself as its parent answers 404
  `0x80040217`. An update that empties the parent of a business unit answers 204 and the parent stays. A longer
  chain of managers is refused in the same way; the recording tried only a user as their own manager.
- Shared links: only the answer of `GenerateSharedLink` holds the token that `GrantAccessUsingSharedLink` takes. Table
  reads do not show it, and a state export leaves it out. A reset of the state, `RevokeSharedLink` and the deletion of the
  link's `team` row each end the link.
- Entra users: `RetrieveAadUserRoles`, `RetrieveAadUserPrivileges`. An object id without a user answers 400 `0x80041d28`, an
  empty one 400 `0x80040203` (recorded). The answer for an Entra user who is not yet a Dataverse user is not recorded: Mirage refuses it in the same way. Sharing: `RetrieveSharedPrincipalsAndAccess`,
  `RetrieveAccessOrigin`.
- Field security: profiles, field permissions, field sharing and masking rules; `RetrievePrincipalAttributePrivileges`.
  - **One read projection.** Every read route (entity, collection, property, `$value`, navigation, `$expand`, FetchXML
    with link-entities, `$apply`, change tracking, SOAP and TDS) applies computed columns, then column security, then
    masking. An unreadable secured column is null (`$value` answers 204).
    `api.records.projectRow(context, logical, row, { select, unmask, single })` applies the same projection outside the
    Web API.
  - **Masking.** A secured column with an `attributemaskingrule` reads masked for every principal, System Administrators
    included: each match of the rule's regular expression becomes one `maskedcharacter`. A masked whole number is a JSON
    string, also when the rule matches nothing, and the Web API gives the same text as its formatted value (`1234` is
    `"****"`, `-12` is `"-**"`). Null stays null. The case-sensitive
    `UnMaskedData=true` query option (SOAP: the `UnMaskedData` parameter) returns clear values when `CanReadUnmasked`
    allows it: All Records (3) on every read, One Record (1) on single-record reads. Other casings answer 400
    `0x80060888`; without the permission the read answers 200 masked. Rules run as JavaScript regular expressions; one
    that cannot compile reads null with `MASKING_RULE_UNSUPPORTED`. Audit details show masked values; unmasked reads
    write no audit row.
  - **Linking a rule.** Text, multi-line text and whole number columns take a masking rule. A link to a money, decimal or
    float column, or to another type, answers 400 `0x80040203`. A link of that kind that comes with data keeps the column
    masked and is reported as `MASKING_RULE_COLUMN_TYPE`. In Dataverse, masking needs a
    [managed environment](https://learn.microsoft.com/power-platform/admin/managed-environment-overview); any other
    environment refuses every link with 400 `0x80048076`. Mirage does not simulate whether an environment is managed, so
    check that before you deploy.
  - **Masking rules of a Solution.** Mirage imports them from a folder, a ZIP and `ImportSolution`, in the layout two
    exports had (2026-12-23, one unmanaged and one managed): `maskingrules/<rule>/maskingrule.xml` and, for each column
    of that rule, `maskingrules/<rule>/attributemaskingrules/<link>/attributemaskingrule.xml`. Only the folder says which
    rule a link belongs to. A rule changed after its import, also in its name or labels only, stays as it is, as a
    changed role does. An export writes the present rules and links into the same folders, and an emptied label empty: the import then
    leaves the display name empty. Without a `<displayname>` it is the name of the rule. Spaces in the expression and the
    mask character count and stay, so a rule can mask with a space. The files hold no ids: `ImportSolution` updates a rule or link by
    its name, and gives a new one a new id. A second rule of the same name answers 400 `0x80072013`. A rule or link that you create through the Web API is in the export when the request names the Solution in
    `MSCRM.SolutionUniqueName`; it then has a `solutioncomponent` row (type 74, a link 9820). The next
    start reads a deleted rule or link from the source again, as it does a deleted role. When the rule of a link is missing or has no expression, the column reads null.
  - **Permission to read unmasked values.** An update that sets `canreadunmasked` on a `fieldpermission` also sets
    `canread` to 4, else it answers 400. A column without a masking rule answers 404 `0x80040217`.
  - **Unreadable columns in queries.** A condition on one matches no row, also `eq null` and a negated one (`$filter`
    with lambdas, `$expand` options, `$apply`, FetchXML conditions). In the Web API, a negated condition through a lookup
    matches every row instead, whatever the value. Orders and joins read it as
    null, so a right and a wrong guess answer alike, with one exception that Dataverse has too: the related rows of an
    `$expand` with `$orderby` in a collection read come in the true order of the hidden values. Groups and aggregates
    read the column as null; SOAP and plug-in queries do so for whole numbers and texts
    ([hidden columns](dataverse-parity.md#hidden-columns-in-the-dataverse-web-api)). The base amount of a hidden money column is hidden with it.
  - **Unreadable lookups.** A lookup column can be secured. For a caller who cannot read it, the lookup is null in every
    join, condition, order, group and expansion, also when the related row is readable
    ([secured lookups](dataverse-parity.md#secured-lookup-columns)).
  - **Masked whole numbers in lists.** A list, a subgrid, a dialog and their downloads show the masked text, for example
    `****50`. How a hosted list shows it is not recorded.
  - **Masked columns in queries.** Only a condition written on a masked column of a table in the query is refused, and only
    without `CanReadUnmasked` All Records: 400 `0x80041155` "Filtering on masked attributes without the read unmasked
    column permission is not allowed." Everything else runs on the stored values, and the result is masked. The Web API,
    SOAP and plug-ins answer alike ([masked columns](dataverse-parity.md#masked-columns-in-the-dataverse-web-api)).
  - **A mask does not stop guessing.** A condition through a relationship compares the stored value, so a masked reader can
    find it by trying values. Where that matters, take the read permission on the column away from the reader.
  - Still refused with `0x80041155`, because the answer of Dataverse is not recorded: a condition in `all(...)`, in
    `$apply=filter(...)` through a lookup, and through a relationship inside an `$expand`; `sum` and `avg` of a masked text
    in a `link-entity`; and every condition, order, group, aggregate and `distinct` of `ExportRetainedData`.
    The last cannot be recorded: the recorded organization has no store for retained data, and Dataverse answers 400
    "Insights store database is not provisioned for this organization.".
  - The flow action List rows follows the Web API. How Dataverse answers it to a caller who reads the column masked is not
    recorded: it needs a connection signed in as that caller and is outside the purpose of a local development tool.
  - **Masked columns in SQL (TDS).** An application user with the role and the column security profile System
    Administrator reads stored values with the columns' own types. Recorded on 22 December 2026 in two runs: the select
    list, `WHERE` with `=` and `>`, `ORDER BY`, `GROUP BY` with `COUNT(*)`, `SUM`, `MAX`, multiplication and `CAST`, for
    whole numbers and text in single `SELECT` statements on one table. Joins, `DISTINCT`, window functions, subqueries
    and rules on other column types are not recorded; Mirage uses the stored values there too. How Dataverse answers
    other callers is not recorded. Mirage shows them the masked value, as text
    (`nvarchar`) also for a number, and refuses the column with error 50000 and the message above in `WHERE`,
    `JOIN ... ON`, `GROUP BY`, `HAVING`, `ORDER BY` (expression, name or ordinal), `DISTINCT`, `UNION` without `ALL`,
    `INTERSECT`, `EXCEPT`, `OVER (...)`, `PIVOT` (which groups by every column it does not name), or as an aggregate
    argument, with or without `OVER` (`COUNT(column)` is allowed, `COUNT(DISTINCT column)` is not). A scalar subquery
    that returns a masked column compares the masked text, so a guess of the clear value matches no row. `FIRST_VALUE`,
    `LAST_VALUE`, `LAG`, `LEAD`, `UNPIVOT` and a checksum in the select list work on the masked text, so they tell no
    more than it does; the column they give counts as masked too.
  - `InitializeFrom` answers and the `ExportRetainedData` workbook carry hidden columns as null and masked columns masked.

**Record hooks** (extension authors). Write hooks run in three stages: `beforeWrite` (pre-operation, before the store
write), `external` (the main operation, after the store write passed every check, inside its transaction; virtual-table
providers use it) and `afterWrite` (post-operation). `external` and `afterWrite` hooks share one info object, so an
`external` hook that re-keys a created row sets `info.id` for later hooks. `api.recordHooks.add(name, fn, module)` takes
an optional module name that refusals name. Non-Web API writers (plug-ins, flows, the portal) run the same hooks; see
[one write pipeline](dataverse-parity.md#one-write-pipeline). Only text columns with the Email format and Email-typed
columns are normalized to lower case.

### Managed identity and federated credentials

`managedIdentity.mode` picks the one endpoint that answers; all share one token issuer:

- `appservice`: `/msi/token` with the identity header secret (shown on the first `GET /_sim/api/dataverse` only).
- `imds`: `/metadata/identity/oauth2/token` with the `Metadata` header.
- `arc`: the Arc challenge on the IMDS path; each challenge secret is a single-use file under `.paqvilo/mirage`. The
  challenge names the file in a header, which carries only ASCII. When the project path has other characters, the files
  are in a private folder of your account instead: `/tmp/paqvilo-<uid>` on macOS and Linux, the temporary or local
  application data folder of your profile on Windows. If that folder cannot be used either, the diagnostic
  `MANAGED_IDENTITY_KEY_FOLDER` says so at the start and token requests answer 500 with the reason. Read the file name
  from the `WWW-Authenticate` header; do not build it from the project path.

The optional `resourceId` on a configured or locally registered identity selects that identity by its Azure Resource
Manager path. Use an invented path such as
`/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/demo/providers/Microsoft.ManagedIdentity/userAssignedIdentities/demo-worker`.
Supply just one selector per request. [App Service](https://learn.microsoft.com/en-us/azure/app-service/overview-managed-identity)
calls it `mi_res_id` and [IMDS](https://learn.microsoft.com/en-us/entra/identity/managed-identities-azure-resources/how-to-use-vm-token)
calls it `msi_res_id`. Mirage accepts both spellings and compares identifiers case-insensitively. No Azure lookup
occurs.

The separate `resource` parameter names what the token is for:

- The organization's origin. The token's audience is that origin.
- The API of a registered application, as `api://<appId>` or `<appId>`. The token carries that audience and the
  identity's `appid`, as a client credentials token does. Your own local API can accept it; the Web API answers 401.
- A loopback URL without a port, such as `http://127.0.0.1/`, or an entry of `managedIdentity.resourceAliases`. Azure
  libraries drop the port when they go through `http_proxy`. Both name this organization, so the audience is its
  origin. Aliases are `http` or `https` URLs. Host casing and a trailing slash do not matter.

- With [`graphUsers`](#graph-user-lookups), Microsoft Graph.
- Another organization of the same [tenant](toolkit-integration.md#several-organizations-behind-one-authority), for an
  identity of the site that is the authority. Give the identity a user in that organization as well: list it under
  `managedIdentities` of both sites.

Any other resource answers 400 `invalid_resource`, so does the origin of an organization outside the tenant. Each
tenant is a directory with its own token signing key. Azure has the same limit:
[a managed identity cannot access a resource of another
directory](https://learn.microsoft.com/entra/identity/managed-identities-azure-resources/managed-identities-faq#can-i-use-a-managed-identity-to-access-a-resource-in-a-different-directorytenant).
Within a tenant Mirage is narrower than Azure: an identity of a site that is not the authority gets tokens for its own
organization only.

```yaml
dataverse:
  managedIdentity:
    mode: appservice
    resourceAliases: ['https://contoso.example.test']
```

A [companion service](data-packs.md#companion-services) with `managedIdentity` gets the matching variables from Mirage.

The other mode's path is refused, and these
endpoints send no CORS headers, so a page on another origin cannot read a token. Managed identities are application
users, listed in the `managedidentities` table. Federated credentials come from `applications[].federatedCredentials`
with `federatedIssuers`, or from the [administration endpoint](#endpoints).

You can exercise [Dataverse plug-in identity registration](https://learn.microsoft.com/en-us/power-platform/admin/set-up-managed-identity)
locally with invented identifiers. Create a version 2 `managedidentities` record and bind its id to a plug-in assembly
or package using `managedidentityid@odata.bind`. These records survive simulator registration changes, even when a
local endpoint identity uses the same application id. A separately created row grants no roles or endpoint access.
The [SubjectScope choice](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/reference/entities/managedidentity#subjectscope)
for value 1 uses the published label `EnviornmentScope`.

The CLR host refuses `IManagedIdentityService.AcquireToken` with `LocalPluginManagedIdentityUnavailable` on every call.
Check the local `PLUGIN_CLR_MANAGED_IDENTITY` diagnostic for the binding. A `bound` reason means the assembly or
package references a managed identity record with credential source 2 and the record is active. Other reasons flag
missing or conflicting bindings, an inactive record, an unexpected credential source or a mismatched explicit id.
This check omits scopes and requested ids from SDK trace inputs. It performs no certificate validation, Azure
federation or token issuance.

### SQL (TDS) endpoint

The read-only SQL endpoint ("Enable TDS endpoint") listens on loopback, on an ephemeral port unless `tds.port` is set,
reported as `tdsPort` in the API status and `/_sim/`. Its refusals and accepted forms follow a live organization,
recorded as an administrator (two agreeing runs). What is not recorded is marked below.

- **Switched off.** `tds.enabled: false`, `tdsEnabled: false` at runtime, or
  `<EnableTDSEndpoint>false</EnableTDSEndpoint>` in `orgdborgsettings` of the organization row each switch the endpoint
  off. A login still succeeds. Every query answers 40000 "TDS protocol endpoint is disabled for this organization. For
  more information, please visit http://aka.ms/EnableSQLForCDS", also on a connection that is already open. That
  connection works again once the endpoint is on. A `PATCH` of `orgdborgsettings` keeps the elements it leaves out.
- **Writing `orgdborgsettings`.** The text is read as XML. The stored text has no CDATA sections and no space between the
  elements. A comment is refused with 400 `0x80048514` "Invalid Organization Setting passed in: #comment. Please check the
  datatype and pass in an appropriate value.", and nothing is stored. Remove comments from the text before you send it.
  This is recorded for a comment between two settings; here it holds for a comment anywhere in the text.
- **Not recorded for such a write:** a wrong value and an unknown name. Here a value that is no number in the range of
  `BypassBusinessLogicExecutionStepIdsLimit` gets the same refusal with the name of the setting. Any other element is
  stored as it is. Entities keep their text, a prefix does not make another setting, and `null` or an empty text clears
  all settings.
- **A text that is no well-formed `<OrgSettings>` document** is refused with a local 400 (over SOAP a fault) that says what
  is wrong, and nothing is stored. How Dataverse answers is not recorded, on purpose: such a write goes to the settings of
  a whole organization, and nobody can show beforehand that it can be undone. Do not try it on a real organization.
- **Reading `orgdborgsettings`.** Everything that depends on the text reads it the same way, also in seeded or imported
  state. A stored text that cannot be read gives the default of each setting, without an error.
- **Login** takes an Entra access token (FEDAUTH). A SQL login answers 18456 "Login failed: Request is not
  authenticated.", text that is no token 18456 "Login failed: IDX12729: Unable to decode the header ...". Both end with
  the two lines shown below. The answers to other bad tokens, a user outside the organization and a disabled user are
  not recorded: they are 18456 with a local text.
- **Permissions.** Each table read runs as the caller through the record handlers, so table, field and row security
  apply to every statement form. How Dataverse answers a limited user over SQL is not recorded. Each query reads the
  user anew: on an open connection a move to another business unit takes effect, and a user who is disabled meanwhile
  gets error 18456 (not recorded). Service-protection rejections answer 40501 (not recorded).
- **A refused statement** answers error 40000, class 16, state 1. The message is a JSON object and two lines; the
  connection stays usable. A zero-width space (U+200B) follows the word "statement", so compare the number or a part of
  the text:

  ```text
  {"Message":"'INSERT' statement<U+200B> is not supported. Line:1, Position:1"}
  RequestId: TDS;<guid>;<n>
  Time: <iso time>
  ```

  An unknown function answers "Unsupported sql function x_none.", an unknown table "Invalid table name x_none.", both
  with the line and position. The whole batch is checked first, so an unknown name is refused also in a branch that does
  not run. `<guid>` stands for the connection. `<n>` counts its requests: the login is 1, the first batch 2, and each
  batch adds 1, also one that succeeds.

- **An error of a running query**, such as a division by zero, a failed conversion or an overflow, answers 40001. The
  first line is plain text, not JSON, and the same two lines follow.
- Query time limit: 2 minutes when the batch has a JOIN or APPLY, a nested FROM or a `*` column, else 5 minutes; it also
  applies between `GO <count>` repeats (at most 1,000).
- Statements: `SELECT` with `DISTINCT`, `TOP n [PERCENT]`, aliases, `*` and `alias.*`, `SELECT @v = expr`, `DECLARE` and
  `SET`, separated by `;` or a line break; `GO` on its own line ends a batch. `IF ... ELSE`, `BEGIN ... END`,
  `BEGIN TRY ... BEGIN CATCH` (an error 40001 runs the `CATCH` block, not recorded),
  `DECLARE @t TABLE (...)` (always empty, because `INSERT` is refused) and `DECLARE c CURSOR FOR ...` (no effect).
  Output columns may repeat a name or have none, except in a derived table (40000). Parameterized client queries arrive
  as `sp_executesql` RPC calls, the only procedure accepted; `EXEC` in batch text is refused. A parameter keeps the type
  it was sent as, so a decimal compares as a number and a date as a point in time.
- `SELECT @v = expr` follows `ORDER BY` and `TOP`: the last of the ordered and limited rows decides the value, and each
  row reads what the row before it assigned.
- `SET` options hold until the end of the batch; the next batch of the connection starts with the defaults. `DATEFIRST`,
  `DATEFORMAT`, `LANGUAGE`, `ROWCOUNT`, `FMTONLY` (columns without rows), `NOEXEC` and `PARSEONLY` (no result set) have
  an effect. The others are accepted without one: `ANSI_NULLS`, `ANSI_PADDING`, `ANSI_WARNINGS`, `ARITHABORT`,
  `DEADLOCK_PRIORITY`, `LOCK_TIMEOUT`, `NOCOUNT`, `QUOTED_IDENTIFIER`, `SHOWPLAN_ALL`, `STATISTICS IO`, `TEXTSIZE`,
  `TRANSACTION ISOLATION LEVEL`, `XACT_ABORT` and the like. `CONTEXT_INFO`, `IDENTITY_INSERT` and unknown names are
  refused.
- `SET LANGUAGE` takes nine languages by their own or their English name: `us_english`, `British`, `Deutsch`, `Français`,
  `Español`, `Italiano`, `Nederlands`, `Português` and `polski`. `@@LANGUAGE` answers the own name. The week starts on
  Sunday (`@@DATEFIRST` 7) for `us_english` and `Português`, else on Monday. `03/04/2026` is a day in March for
  `us_english` and in April for the others. Any other name answers 40000; SQL Server's further languages are not recorded.
- Types: column values, literals and parameters convert by T-SQL data type precedence, so text beside a number, date or
  bit converts to that type (error 40001 when it cannot) and `CASE`, `COALESCE`, `ISNULL` and `UNION` give one type for
  all their branches. Date text without a style is ISO (a trailing `Z` is accepted), `yyyymmdd` or `mm/dd/yyyy`.
- Types on the wire: every column is nullable. A text of any type arrives as `nvarchar(max)`, a date or date and time as
  `datetime2(7)`, also after `CAST(... AS date)`, and a money or decimal as `decimal(38,17)`. A `datetimeoffset` arrives
  as text (`1/2/2026 12:00:00 AM +00:00`), a `time` as `bigint` ticks and `versionnumber` as text. A number with 22 or
  more digits before the point does not fit and answers 40001 "Arithmetic Overflow.". One with 20 or 21 digits is
  accepted; its value is not recorded.
- Sources: `dbo` tables, derived tables (alias required), `(VALUES ...) AS q(a)`, `OPENJSON(text)`,
  `STRING_SPLIT(text, separator)`, `PIVOT`, `UNPIVOT`, and the names in `sys.databases` (`name`), `sys.tables` (`name`) and
  `INFORMATION_SCHEMA.TABLES` (`TABLE_NAME`). Table hints (`NOLOCK`, `READPAST`, `INDEX(1)`, `FORCESEEK` and others),
  join hints (`INNER HASH JOIN`) and `OPTION (...)` (`MAXDOP 1`, `RECOMPILE`, `USE HINT (...)` and others) are read and
  ignored; an unknown hint is refused. Joins:
  `INNER`, `LEFT`, `RIGHT`, `FULL` (optional `OUTER`), `CROSS JOIN`, `CROSS APPLY` and `OUTER APPLY` over a derived
  table. One statement may build 1,000,000 intermediate rows (error 40000 past that, a local limit): a join whose `ON`
  clause compares columns for equality counts only the pairs that are equal, any other join every pair. A subquery that
  reads nothing of the outer row runs once.
- Clauses: `WHERE`, `GROUP BY`, `HAVING`, `GROUP BY ... WITH ROLLUP`, `ORDER BY` (expressions or ordinals),
  `OFFSET ... FETCH`, `UNION`, `UNION ALL`, `INTERSECT`, `EXCEPT`. Predicates: comparisons, `LIKE` (see [Dataverse
  queries](dataverse-parity.md)), `BETWEEN`, `IN`, `IS NULL`, `EXISTS`, `CASE`, scalar and derived subqueries, `ANY`,
  `SOME`, `ALL`.
- Window functions: `ROW_NUMBER`, `PERCENT_RANK`, `CUME_DIST`, `LAG`, `LEAD`, `FIRST_VALUE`, `LAST_VALUE` and the
  aggregates with `OVER ([PARTITION BY ...] [ORDER BY ...])`, with a frame in `ROWS`, or in `RANGE` between `UNBOUNDED`
  and `CURRENT ROW`. Refused, as recorded: `RANK`, `DENSE_RANK`, `NTILE`, `COUNT(DISTINCT ...) OVER`, a frame without
  `ORDER BY`, `RANGE` with a number, a named window (`WINDOW w AS`) and `PERCENTILE_CONT`.
  `STDEV`, `STDEVP`, `VAR`, `VARP` and sums of `float` values cost more on large moving frames, because each frame is added
  up again to keep the values exact.
- Aggregates: `APPROX_COUNT_DISTINCT`, `AVG`, `CHECKSUM_AGG`, `COUNT`, `COUNT_BIG`, `GROUPING`, `MAX`, `MIN`,
  `STRING_AGG`, `SUM`, `STDEV`, `STDEVP`, `VAR`, `VARP`. `DATEADD`, `DATEDIFF`, `DATEPART` and `DATENAME` take the
  datepart as a bare name or an abbreviation (`day`, `dd`). Scalar functions model T-SQL semantics (string, date, math,
  null handling, `CAST`, `CONVERT`, `TRY_CONVERT`); the `tds-sql` parity cases compare their results with Microsoft SQL
  Server.
- `CHECKSUM`, `CHECKSUM(*)`, `CHECKSUM_AGG` and `BINARY_CHECKSUM` give the recorded values. `CHECKSUM` ignores case,
  accents, hyphens, apostrophes and trailing spaces, and `ß` counts as `ss`. A null counts as 2147483647, and so does a
  column the caller may not see. `CHECKSUM(NULL)` and `BINARY_CHECKSUM(NULL)` are refused.
- Recorded for a checksum are letters, digits, spaces, a tab, a line feed, `_ / @ # & ( , : + . €` and one value of each
  type. Not recorded, so do not compare them with Dataverse: other characters, decimals other than 1.5, negative `bigint`
  values and dates with a time of day.
- `CURRENT_USER` is the user ID in braces, `DB_NAME()` the organization's unique name and `OBJECT_ID(...)` NULL.
- Refused, as recorded: DML, `MERGE`, DDL, `TRUNCATE`, `GRANT`, `EXEC` (also a misspelt first word), `WITH`,
  `SELECT INTO`, `FOR XML` and `FOR JSON`, `GROUP BY ROLLUP(...)`, `CUBE(...)` and `GROUPING SETS`, `BEGIN TRANSACTION`,
  `USE`, `PRINT`, `RAISERROR`, `THROW`, `WAITFOR`, `WHILE`, `TABLESAMPLE`, other databases and schemas. `COMMIT` and the
  other statement words follow the same pattern (not recorded).
- Refused here with a local text, because how live answers is not recorded: `FREETEXT`, `AT TIME ZONE`, `OUTPUT`, `APPLY`
  over anything but a derived table, and the `SET` options, table hints and query hints of SQL Server that are not
  recorded.
- `SELECT *` returns the columns Mirage knows by logical name, compared in upper case, so `_` follows the letters. The
  primary key stands in its alphabetical place. A choice, yes/no or state column has a `<column>name`, a lookup a
  `<lookup>name`. A lookup to a user, a team, an account or a contact also has a `<lookup>yominame`, `ownerid` an
  `owneridtype` (the object type code) and an `owneriddsc`, and many lookups of the standard tables a `<lookup>dsc`. A
  column that no read returns is left out. `isprivate` and `iscompressed` keep their `isprivatename` and
  `iscompressedname`.
- `crm_moneyformatstring` and `crm_priceformatstring` stand at the very end of own tables and of standard tables with
  money columns.
- `activitytypecode`, `objecttypecode`, `objectidtypecode` and `regardingobjecttypecode` are object type codes (`int`),
  not table names. Compare the first two by `activitytypecodename` and `objecttypecodename`.
- Values of the added columns: a `<lookup>dsc` is 0 in every row, also without a lookup value. A `<lookup>yominame`
  repeats the name of a user or a contact and is NULL for an account. `isprivatename` is `No`. The two format strings give
  the currency of the row, for the euro `"€"###,###,###,##0.00;("€"###,###,###,##0.00);"€"0.00` with a zero-width space
  (U+200B) after each `"€"`.
- Not recorded: the values of `entityimage` (NULL here), `iscompressedname` and the type codes of a task or a note, and
  the format strings of a row without a currency (NULL here) or of a currency without two decimals. The columns are
  recorded for `account`, `contact`, `systemuser`, `task`, `annotation` and own tables; other tables follow the same rules.

## Administration

The **Organization identity & API** view (`/_sim/#dataverse`) shows organization availability separately from the HTTP
listeners and manages staff users and roles, model-driven browser sessions, application registrations, one-time secrets,
public certificates and federation. Staff administration works with the HTTP API off; listener settings change in
Project setup and apply after restart. A created secret is shown once; dismissing it, leaving the view or reloading
drops it, and later reads return only a hint.

### Endpoints

Under the administration API (`/_sim/`). Every write needs the `X-Sim-CSRF` header. Secrets appear only in create
responses; reads show `hint` and `expiresOn`. A `password` is 8 to 256 characters, stored hashed, never returned (reads
show `passwordSet`).

| Method and path                                                             | Effect                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /_sim/api/dataverse`                                                   | Status: `enabled`, `organizationAvailable`, `origin`, `tlsOrigin`, `authority`, `tenantId`, `organizationId`, `uniqueName`, `version`, `tdsPort`, `managedIdentity`, `grantTypes`, applications, managed identities, `environment`, users (`passwordSet`), roles, workflows, recent requests, `certificateFile`, `trustCertificateFile` and `certificateFingerprint`.           |
| `GET /_sim/api/dataverse/certificate`                                       | The https listener's CA certificate (`application/x-pem-file`), never its key; the only copy in dry run. 404 `DataverseTlsDisabled` without `tls`.                                                                                                                                                                                                                              |
| `GET /_sim/api/dataverse/requests`                                          | The newest requests with their queries, oldest first; `?since=<time>` and `?appId=<id>` narrow them. See [which requests an application repeats](#which-requests-an-application-repeats).                                                                                                                                                                                       |
| `GET /_sim/api/dataverse/requests/groups`                                   | The requests of the last 300 seconds by application and query, with their share of the request limit; `?appId=<id>` narrows them.                                                                                                                                                                                                                                               |
| `GET /_sim/api/dataverse/session`                                           | Current model-driven staff principal with roles, eligible users and the local-administrator option; `current.kind: "unavailable"` with a `message` when this runtime cannot verify the selection (data requests then answer 401).                                                                                                                                               |
| `POST /_sim/api/dataverse/session`                                          | `{ userId }`: select an enabled interactive user in this browser's signed, runtime-specific HttpOnly session cookie.                                                                                                                                                                                                                                                            |
| `DELETE /_sim/api/dataverse/session`                                        | Reset this browser to local administrator. An invalid, deleted, disabled or expired selection otherwise fails without escalating.                                                                                                                                                                                                                                               |
| `POST /_sim/api/dataverse/applications`                                     | `{ displayName, appId?, roles?, publicClient?, redirectUris?, spaRedirectUris?, allowedGrants? }`, checked as in settings; `roles` defaults to System Administrator and `allowedGrants` to `client_credentials`. 201 `{ appId, systemuserid, secret }`. An `appId` that already has an application user (managed identities included) answers 409 `DataverseApplicationExists`. |
| `PATCH /_sim/api/dataverse/applications/<appId>`                            | `{ displayName?, publicClient?, redirectUris?, spaRedirectUris?, allowedGrants? }`, checked as at registration; a new `displayName` renames the application user. 200. 404 `DataverseApplicationNotFound`.                                                                                                                                                                      |
| `DELETE /_sim/api/dataverse/applications/<appId>`                           | Removes the registration and its application user. 204.                                                                                                                                                                                                                                                                                                                         |
| `POST /_sim/api/dataverse/applications/<appId>/secrets`                     | 201 `{ id, secret, hint, expiresOn }`.                                                                                                                                                                                                                                                                                                                                          |
| `DELETE /_sim/api/dataverse/applications/<appId>/secrets/<id>`              | 204.                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /_sim/api/dataverse/applications/<appId>/certificates`                | `{ certificatePem }` (SHA-1 and SHA-256 fingerprints become `x5t` / `x5t#S256`) or `{ publicKeyPem }` (digests of its DER SPKI). 201 `{ thumbprint, thumbprint256 }`.                                                                                                                                                                                                           |
| `DELETE /_sim/api/dataverse/applications/<appId>/certificates/<thumbprint>` | By SHA-1 or SHA-256 thumbprint. 204. 404 `DataverseCertificateNotFound`.                                                                                                                                                                                                                                                                                                        |
| `POST /_sim/api/dataverse/applications/<appId>/federated-credentials`       | `{ issuer, subject, audiences?, jwks }`: adds a credential and its issuer's public keys. 201. A duplicate issuer and subject answers 409.                                                                                                                                                                                                                                       |
| `DELETE /_sim/api/dataverse/applications/<appId>/federated-credentials`     | `{ issuer, subject }`; the issuer's keys stay. 204. 404 `DataverseFederatedCredentialNotFound`.                                                                                                                                                                                                                                                                                 |
| `POST /_sim/api/dataverse/users`                                            | `{ fullname, domainname, objectId?, roles?, accessmode?, businessUnitId?, password? }`. 201 `{ systemuserid, azureactivedirectoryobjectid }`. A `domainname` already in use (any casing) answers 409 `DataverseUserExists`.                                                                                                                                                     |
| `PATCH /_sim/api/dataverse/users/<systemuserid>`                            | `{ roles?, isdisabled?, accessmode?, password? }`. 200.                                                                                                                                                                                                                                                                                                                         |
| `POST /_sim/api/dataverse/managed-identities`                               | `{ displayName, clientId?, principalId?, resourceId?, roles? }` (new GUIDs and `Basic User` by default). 201 `{ clientId, systemuserid }`. 409 `DataverseManagedIdentityExists`.                                                                                                                                                                                                |
| `DELETE /_sim/api/dataverse/managed-identities/<clientId>`                  | Removes an identity added here with its application user. 204. 409 `DataverseManagedIdentityConfigured` for one from settings, 404 `DataverseManagedIdentityNotFound`.                                                                                                                                                                                                          |
| `PATCH /_sim/api/dataverse/workflows/<id>`                                  | `{ mode, mock? }`: `handler`, `placeholder`, `mock` (`{ status: 30 or 31, message? }`) or `disabled`. Trigger rules are not editable. 200. 404 `DataverseWorkflowNotFound`.                                                                                                                                                                                                     |
| `PATCH /_sim/api/dataverse/environment`                                     | Any of `auditing`, `duplicateDetection` (booleans on the organization row; 404 `DataverseOrganizationNotFound` without it; `auditing` also sets the platform override `IsAuditEnabled` where the project gives that value), `tdsEnabled`, `pluginTimeoutSeconds` (1 to 3600), the [limits and `faults`](#changing-limits-while-mirage-runs). 200.                               |
| `POST /_sim/api/dataverse/token`                                            | 501 `NotAvailable`: create a secret and use the token endpoint.                                                                                                                                                                                                                                                                                                                 |

On the Power Pages host, `POST /_sim/api/reset` keeps registrations, passwords, users and their role assignments,
rebuilds the startup preset and the datasets of the startup profile, re-seeds the other security tables and expires
change-tracking tokens. A standalone runtime has no reset route (404).
The seeded tables are ordinary tables to the portal: `/_api/systemusers` answers 404 `9004010C` until
`Webapi/systemuser/enabled` is true, then follows table permissions (403 `90040120` without read);
Liquid and FetchXML read them under the same permissions.

## Standard tables

The simulator seeds the 167 standard tables of the [Dataverse table
reference](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/reference/about-entity-reference),
generated from a pinned revision of its source into `mirage/lib/dataverse-standard-tables.json` (names, types, option
labels, ownership and relationships; no descriptions; CC BY 4.0, see [NOTICE](../../NOTICE)). Seven are elastic
(`backgroundoperation`, `appnotification`, `flowrun` and the four `sourcecontrol*` tables). Columns prefixed `adx_`,
`msa_`, `msdyn_`, `mspp_`, `msdynce_`, `msft_` or `msfp_` are left out, except in six allow-listed `msdyn_` tables.
The [site map table](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/reference/entities/sitemap)
is seeded too, from `mirage/lib/dataverse-standard-sitemap.json`. The generator does not write that file.

- They are seeded when the API starts, as empty `dataverseOnly` stand-ins. A Solution or preset mapping replaces the
  stand-in. For elastic tables the runtime fills in a missing table type and partition key. An explicit `tableType`
  takes precedence. Dataverse reads include missing standard navigations without adding them to portal mappings.
- The portal sees a standard table only through `Webapi/<table>/enabled` and table permissions (until enabled,
  `/_api/accounts` answers 404 `9004010C`).
- A contact or lead write composes `fullname` from `firstname`, `middlename` and `lastname` in the organization's
  `fullnameconventioncode` order (default 1: first and last name); a supplied `fullname` is replaced, and `yomifullname`
  is composed from the yomi parts, or is the `fullname` when there are none.
- Regenerate with `node scripts/dataverse-standard-tables.mjs`. Microsoft's public repository of the pages is gone, so the
  script reads the pinned revision from the [Software Heritage](https://archive.softwareheritage.org/) archive and
  checks the hash of each page. The archive answers 120 requests an hour and there are 167 pages: the first run stops at
  the limit, and a second run an hour later goes on. The pages stay in `.paqvilo/standard-tables-cache/`. `--check` exits 1 when the committed file differs, `--out <path>` writes elsewhere,
  `--commit <sha>` reads another revision and `--allow <table>,...` accepts parse problems for the named tables.

### Which requests an application repeats

Mirage keeps the newest requests of the Dataverse listener in memory: `dataverse.requestLogSize` of them, 5000 by default. When
their text together passes about 16 million characters, the oldest ones go earlier.

`GET /_sim/api/dataverse/requests` answers `{ requests, until, complete, limit }`. An entry has `at` (the start) and `ms`,
`method`, `path`, `query`, `operation` (the function, the action or the SOAP message), `status`, `appId`, `userId`, `grant`,
`kind`, `requestId`, `traceId` and `spanId`. The entry of a `$batch` has `parts`: `{ method, path, query, operation }` of each
request in it, change sets included. The entry of a `$batch` or an `ExecuteMultiple` also has `failedItems`, the number of its
requests that failed, whatever its own `status`; a change set that is rolled back counts as the one request that failed.
`GET /_sim/api/diagnostics` names each of them under the same `requestId`.

- **Values.** `query` keeps the options, tables, columns and operators and has `?` for each literal value:
  `$filter=statecode eq ?&$select=name`. At [trace level](tracing.md) `full` it has the values, with credentials hidden, for
  requests to the Web API; the parameters of the sign-in endpoints stay hidden. The level at the time of the request
  counts. `path` is the path as sent, with the keys in it. Headers and bodies are never kept.
- **Polling.** `since` takes milliseconds since 1970 or ISO 8601 with `Z` or an offset, and selects the requests that ended at
  or after that time. Pass `until` of one answer as `since` of the next. A request that ended in that very millisecond can come
  twice: `requestId` tells. `complete: false` means that the log had already dropped requests of that time; raise
  `requestLogSize` or poll more often.
- **Groups.** `GET /_sim/api/dataverse/requests/groups` counts the requests that started in the last 300 seconds by
  application (`applications`) and by application and query (`groups`). Requests that differ only in their literal values, keys
  included, are one group; a `$batch` is grouped by the requests in it. `failed` counts answers of 400 or more, `failedItems` the
  failed requests inside batches, when there are any.
- **Request limit.** `requestLimit` is the limit in force of `serviceProtection.requestsPer300s`, or null when none is set.
  The limit applies to each user, so `limitShare` is `busiestUserRequests` divided by the limit: 0.5 is half of it.
  `countedRequests` leaves out what the limit does not count, such as refused requests and token requests. A `$batch` counts as
  one request, as in the limit that Mirage applies.

```sh
curl "http://127.0.0.1:4173/_sim/api/dataverse/requests?since=2026-01-31T10:00:00Z&appId=<application id>"
```

The Organization identity & API view shows the groups under **Recent requests**.

### The site's own tables

An enhanced data model export is readable through the platform's own tables too: `powerpagesites`, `powerpagesitelanguages`
and `powerpagecomponents`. The `mspp_` tables are views of the same records.

- Columns come from the export only. `content` is the JSON text of a record's settings, with names without a prefix; a
  relationship to web roles keeps its name (`adx_entitypermission_webrole`). `solutionid`, `ismanaged`, `componentstate`,
  `searchcontent` and `filecontent` are not simulated, and owner and audit columns are empty until a row is written.
- A write to a component is a local change of the site, like a write to its `mspp_` row: the export stays as it is, the
  portal and the other table follow. A name that is taken out of `content` reads as null afterwards.
- `content` that is not a JSON object, and another `powerpagecomponenttype` for an existing component, answer 501. What the
  service does with them is not recorded.
- The portal Web API cannot write these tables (501), whatever the table permissions say.
- `powerpagesusermappings` lists the rows that [enhanced authorization](dataverse-parity.md) keeps for visitors, with
  `contact`, `systemuser`, `parentcustomerid` and `siteid`, and `recordfilters` the filters of the generated security roles.
- `powerpagecomponent_mspp_webrole_contactset` lists the web roles of the contacts, for every site of the organization. Its
  counterpart of a standard site is `adx_webrole_contactset`.
- A standard data model site has none of these tables.
- A standard data model site has the web roles of its table permissions as `adx_entitypermission_webroleset`, one row for each
  role that a permission of the export names, and as the navigation property `adx_entitypermission_webrole` of
  `adx_entitypermission` and `adx_webrole`. FetchXML can link through `adx_entitypermission_webrole`. The rows are read-only
  (501). A role that the export does not hold has no row. Rows of that table in the local data replace the derived ones, all of
  them: supply the links of every permission or none. When permissions lose roles so, the runtime reports
  `PERMISSION_ROLE_LINKS_REPLACED` with their number and the preset or dataset that supplied the rows. `mirage inspect` reports
  it from the saved state, or else from the rows that a startup preset declares: it generates no data. The portal keeps
  applying the permissions of the export.
- Web role memberships that are assigned (`simulator.contactRoles`, personas) stay when a dataset merges rows into the
  membership table of a state that stores none yet.
- A Solution that holds a part of a site table, such as `adx_webrole` with one own column, adds its columns; the columns of the
  platform stay.

## Not simulated

- A hosted Dataverse service, PAC deployment or external OAuth federation. Sources, the app catalogue, trusted
  implementations and local state decide behaviour; uploaded plug-in assemblies run as described in
  [plug-ins](dataverse-plugins.md).
- The complete native business logic of installed Dynamics applications; registered operations follow modelled or
  documented contracts.
- Unsupported metadata query criteria and operators fail explicitly; a declared schema type does not prove every native
  query shape executes.
- Browser MSAL.js sign-in beyond the minimal picker.
- Microsoft Graph beyond the [user lookups](#graph-user-lookups).

## SDK compatibility checks

Real clients from `mirage/test-sdk/` run against a local organization. `toolkit-client` runs in the first Mirage unit
lane of `npm run validate`. `npm run ci:sdk:prepare` prepares the other clients (a pinned Python environment and a clone
of Microsoft's samples under `.paqvilo/sdk-gates/`), and `npm run ci:sdk` runs all gates and fails when a client is
missing; full validation runs it. It also runs the [Azure Functions](azure-functions.md) gate, `functions-worker`.
`npm run test:sdk` runs the gates directly. Without `dotnet` it skips the C# gates, and without its Python environment
`python-dataverse`. Other gates that are not prepared, such as the npm ones, fail.

| Gate               | Client                                                                                                   | Exercises                                                                                                                                                                     |
| ------------------ | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toolkit-client`   | `paqvilo/dataverse` `DataverseClient` and the data loader                                                | `WhoAmI`, metadata reads, stable-GUID upsert, lookup binds, `$ref`, FetchXML paging                                                                                           |
| `dynamics-web-api` | `dynamics-web-api` with `@azure/msal-node`                                                               | client credentials over http and TLS, CRUD, query options, paging, alternate keys, `$batch`, error codes                                                                      |
| `python-dataverse` | Microsoft `PowerPlatform-Dataverse-Client` with `msal`                                                   | TLS `base_url`, picklist labels through `EntityDefinitions`, CRUD, `CreateMultiple`, `$batch`, error details                                                                  |
| `webapi-samples`   | Microsoft `PowerApps-Samples` WebAPIService (C#)                                                         | Microsoft's request shapes for CRUD, `RetrieveMultiple` and `$batch`                                                                                                          |
| `serviceclient`    | `Microsoft.PowerPlatform.Dataverse.Client` (C#)                                                          | port 80 or `http_proxy`, SOAP CRUD, `QueryExpression`, FetchXML, `ExecuteMultiple`, `ExecuteTransaction`, impersonation, faults, a connection string from a companion service |
| `azure-clients`    | `Azure.Storage.Blobs`, `Azure.Storage.Queues`, `Azure.Data.Tables` and `Azure.Messaging.ServiceBus` (C#) | the [Azure SDK endpoints](azure-sdk-endpoints.md), including a restart                                                                                                        |
| `cert-auth`        | `@azure/msal-node` and `Microsoft.Identity.Client` (C#)                                                  | certificate client authentication over the TLS authority                                                                                                                      |
| `tds`              | `tedious` (Node)                                                                                         | FEDAUTH login, `SELECT`, `JOIN`, `GROUP BY`, `UNION`, security trimming, refused `INSERT`                                                                                     |

A passing gate shows that the client authenticates and receives the documented shapes, not that every live environment
behaves identically.

## Record and compare Web API responses

`mirage/dataverse-parity.mjs` records explicit request plans against one Web API, replays them against another and
compares the responses. It infers nothing from SDK mocks or metadata. Keep plans, observations and transcripts in the
owning project under ignored `.paqvilo/`.

```sh
node mirage/dataverse-parity.mjs record --plan plan.json --base http://127.0.0.1:9000/api/data/v9.2/ --out .paqvilo/reference
node mirage/dataverse-parity.mjs replay --plan plan.json --base http://127.0.0.1:9001/api/data/v9.2/ --out .paqvilo/replay --reference .paqvilo/reference/run.json
node mirage/dataverse-parity.mjs diff --reference .paqvilo/reference/run.json --actual .paqvilo/replay/run.json --out .paqvilo/comparison.json [--rules rules.json] [--plan plan.json]
node mirage/dataverse-parity.mjs catalogue --metadata .paqvilo/metadata.xml --out .paqvilo/catalogue.json
node mirage/dataverse-parity.mjs assert --checks checks.json --actual .paqvilo/replay/run.json --out .paqvilo/assertions.json
```

- Exit status is 1 for response differences (including `replay --reference`), failed or unrecorded assertions, a case
  that is not observed, or failed execution. A run directory and an output file cannot be reused ("already exists;
  evidence is never overwritten"). Remote targets need `--allow-remote` and HTTPS; plans with writes need
  `--allow-writes`. Refusals name the missing option or flag, and an unknown option is named ("Unknown option '--x'.
  Run with --help to see supported options."); unexpected failures print only "Dataverse parity command failed; inspect
  private journal and arguments. No automatic retry was attempted." These are tool policy, not authorization to change
  an environment. `--token-env NAME` reads a bearer token from that variable; the transport injects it outside the
  recorded request.
- A plan is `{ schemaVersion: 1, id, cases: [...] }`; each case has a unique `id`, a `family`, a `request` (`method`,
  `path`, and one of `body` (JSON), `bodyText` or `bodyBase64`), optional `acceptStatus`, `dependsOn` (earlier ids),
  `capture` (JSON pointers into the sealed response, such as `/headers/etag` or `/json/@odata.nextLink`) and `covers`.
  `{{variable}}` templates keep a captured primitive's type when used alone. A case without `acceptStatus` records
  whatever happens; an observed response is not proof the feature works.
- Programmatic use: `runSuite(plan, { transport, sink })` with `createRunWriter(directory)`, plus `compareRuns`,
  `coverageReport(plan, run, catalogue, requiredFamilies)`, `inspectCsdl(xml)` and `evaluateAssertions(run, checks)`
  from `paqvilo/mirage/dataverse-parity.mjs`. A transport returns `{ status, headers, bodyBase64 }` from real response
  bytes, must not follow redirects or send credentials outside its origin, and returns `{ transportError: '<code>' }`
  for an unknown outcome; nothing is invented for network failures.
- Writes are journaled: `journal.jsonl` records an fsynced `intent` before each request and each result; a failed or
  interrupted write is never retried. Without `run.json` the run is not complete. Fixtures, identities, cleanup and
  readbacks belong to the plan's owner.
- Comparison covers completeness, plan hashes, status, every header, raw bytes, JSON field presence, types and array
  order, and nested multipart parts. Nothing is sorted, normalized or rewritten, so clocks, ids and ETags usually
  differ. A `rules` file can classify an exact case/path/reference/actual tuple with a reason; classified differences
  still count toward `exactMatch` and the exit status. Unknown or blocked cases never match. Each run embeds its plan,
  and requests are reconstructed from it, so a changed request cannot inherit a response; for a run without an embedded
  plan, pass `diff --plan`. Browser and fetch transports see decoded bytes and normalized headers, not header casing,
  order or compression.
- `evaluateAssertions` checks documentation or SDK claims: each check has an `id`, `caseId`, source kind
  (`documentation`, `sdk-fixture`, `native`), source URL and assertions `{ op, path, expected? }` (`op` is `exists`,
  `absent`, `equals`, `type` or `includes`; `path` is a JSON pointer such as `/json/UserId`). Passing assertions does
  not prove native parity.
- Authorization headers and cookies are withheld; credential-shaped bodies and multipart credential headers are
  rejected before the plan is journaled. Do not run token issuance or credential APIs through the recorder, and keep
  evidence private.
