# Azure Functions

`paqvilo mirage functions-host` runs a built .NET isolated-worker project locally, without Docker, Azure Functions Core
Tools or Azurite. Your own `Program.cs` starts unchanged. The host listens for its HTTP triggers, runs its timers and
passes Service Bus messages between its functions. It is opt-in: start it from a terminal, or let Mirage start it as a
[companion service](data-packs.md#companion-services).

You need the .NET SDK 10 or later, which compiles a small startup hook against your project's assemblies the first time.
If the project's own .NET version is not installed, the host runs it on the next later one and logs a warning. For example,
a `net10.0` project runs on a machine that has only .NET 11. Set `DOTNET_ROLL_FORWARD` to decide this yourself.

The functions run with your user account. The host alone does not restrict what they call.

## Start a project

Build the project, then pass its output folder:

```sh
dotnet build -c Release
npx --no-install paqvilo mirage functions-host --app bin/Release/net10.0
```

The host prints its address and each function. It listens on `127.0.0.1` only. What `Program.cs` writes to the console
while it starts appears once the start of the worker has succeeded, at most the last 262,144 characters of it. A start
that fails shows the end of that output in its error instead.

Ctrl+C or `SIGTERM` stops the host. It asks the worker to stop and kills one that has not ended after 2.5 seconds. The
host does not end a process that a function or `Program.cs` started: that process keeps running, but it can no longer
write to the console of the worker, and many programs end when they try. When Mirage stops a companion service, it ends
such processes as well, with the process group of the service (on Windows, its process tree).

| Option                         | Meaning                                                                                      |
| ------------------------------ | -------------------------------------------------------------------------------------------- |
| `--app DIR`                    | Build output folder, which holds `worker.config.json`. Required.                             |
| `--port PORT`                  | Port of the HTTP triggers. Default: the `PORT` variable, else 7071; 0 chooses a free one     |
| `--timer NAME=INTERVAL`        | Run a timer function at an interval (`500ms`, `30s`, `5m`, `1h`). Repeatable.                |
| `--service-bus MODE`           | `runtime` or `in-process`. See [Service Bus](#service-bus).                                  |
| `--to TOPIC/SUBSCRIPTION=TEXT` | In-process only: deliver messages whose `To` equals the text (case-sensitive). Repeatable.   |
| `--max-delivery-count N`       | In-process only: deliveries before a message moves to the dead-letter queue. Default 10.     |
| `--cors ORIGIN,ORIGIN`         | Origins that may read answers, in place of `Host.CORS`. See [below](#pages-of-the-portal).   |
| `--cors-credentials`           | Allow such requests with cookies, in place of `Host.CORSCredentials`. Not with `--cors '*'`. |
| `--cors-expose-headers NAMES`  | Response headers that such pages may read, comma-separated. Local only.                      |
| `--auth require`               | Answer 401 to a call without a valid token. See [below](#require-a-token).                   |
| `--auth-audience NAMES`        | With `--auth`: accepted `aud` values, comma-separated. If not given, any audience passes.    |
| `--auth-authority URL`         | With `--auth`: local authority with its tenant. Default: `MIRAGE_AUTHORITY_URL`.             |
| `--auth-issuer ORIGINS`        | With `--auth`: other origins under which that authority issues tokens, comma-separated.      |
| `--services FILE`              | Assembly with [local service overrides](#replace-a-service).                                 |
| `--service-client ORIGIN`      | Local Dataverse API for [connection strings](#dataverse-connection-strings).                 |
| `--broker FILE`                | Module that supplies [another broker](#use-another-broker).                                  |

Settings come from the environment, then from `Values` in `local.settings.json`. Keep `CopyToOutputDirectory` set for
`host.json` and `local.settings.json`, as the project templates do. `Host.CORS` and `Host.CORSCredentials` apply unless `--cors` or
`--cors-credentials` is given. Credentials beside the origin `*` start no host, from either place: name the origins. A
request body over 100 MB gets 413. Set `FUNCTIONS_REQUEST_BODY_SIZE_LIMIT` to another number of bytes to change that.

The output shows `[redacted]` in place of connection strings, their keys, settings whose
[name sounds secret](data-packs.md#masked-values), such as `ApiKey`, and values that look like a generated key. A value of
fewer than eight characters is masked only as a whole word, and only when `local.settings.json` names the setting. The host
masks these itself, so `plainEnv` of a companion service does not show them.

## Run it with Mirage

Add a companion service. Mirage chooses the port, waits until every function is loaded and stops the worker with the
runtime. If `Program.cs` throws, `captureStderr` shows its error in the startup failure. With `logFile`, the output of the
host goes to `.paqvilo/mirage/companions/functions.log`, or to `.paqvilo/mirage/companions/<site>/functions.log` for a
portal of a catalogue.

```yaml
dataverse:
  managedIdentities:
    - { clientId: 33333333-3333-4333-8333-333333333333, displayName: Orders, roles: [Basic User] }
providers:
  azureEndpoints: true
  messaging:
    local:
      kind: local-queue
      queues:
        cleanup: {}
      topics:
        orders:
          subscriptions:
            billing: { filters: [{ to: billing }] }
companionServices:
  - name: functions
    command: ['${paqviloNode}', '${paqviloCli}', mirage, functions-host, --app, functions/bin/Release/net10.0]
    admin: false
    captureStderr: true
    logFile: true
    stdin: pipe
    outbound: loopback-only
    managedIdentity: true
    env: { OrdersStorage: '${storageConnectionString}' }
    environmentVariables: { sample_OrdersUrl: '${origin}/api/orders' }
```

- The example expects a finished build. To let `mirage start` build the project when its sources changed, and refuse an old
  build, [declare it in `dotnetBuilds`](companion-builds.md).
- `${paqviloNode}` and `${paqviloCli}` are the Node.js program and the toolkit that run Mirage, wherever they are installed.
- `MIRAGE_DATAVERSE_ORIGIN` holds the address of the local organization. With `managedIdentity`, `DefaultAzureCredential`
  gets tokens for it.
- `outbound: loopback-only` refuses calls to other hosts.
- Every start uses another port. The line `Functions host ready at http://127.0.0.1:PORT` in the log file
  names it; `mirage start` and `mirage status` print the path of the file. When a test or a tool calls the functions
  directly, add `--port, '41234'` to `command` and state `readinessUrl: http://127.0.0.1:41234/`.
- `environmentVariables` sets a variable that plug-ins and flows read. A selected Solution must contain the definition of
  `sample_OrdersUrl`, otherwise the start stops and names it. Leave the line out when nothing reads the address.
- `stdin: pipe` lets the host stop its worker in order when the runtime is killed. Both end with the runtime either way.
- `env` replaces settings of `local.settings.json`, here with the local [storage endpoints](azure-sdk-endpoints.md).

### Pages of the portal

A portal page may read the answer of a function only when CORS allows the origin of the portal. With `port: 0` that origin is
known only when Mirage runs, so pass it with `--cors` instead of writing `*` to `local.settings.json`. `--cors` and
`--cors-credentials` are the options of `func start` in
[Core Tools](https://learn.microsoft.com/azure/azure-functions/functions-core-tools-reference#func-start):

```yaml
companionServices:
  - name: functions
    command:
      - '${paqviloNode}'
      - '${paqviloCli}'
      - mirage
      - functions-host
      - --app
      - functions/bin/Release/net10.0
      - --cors
      - '${portalOrigin}'
      - --cors-expose-headers
      - X-Request-Id
    admin: false
    browserAccess: true
```

- `browserAccess` is needed with [`confinePortalPages`](content-security-policy.md#pages-that-call-a-companion-service).
- `--cors-expose-headers` sends `Access-Control-Expose-Headers`, so that a page can read `X-Request-Id`. It exists only
  here. Neither Core Tools nor the CORS setting of App Service has it, and Learn says that
  [your own CORS code has no effect](https://learn.microsoft.com/azure/app-service/app-service-web-tutorial-rest-api#app-service-cors-vs-your-cors)
  beside the App Service setting. Before you rely on such a header online, check it on the deployed app, or handle CORS in
  your own code or in API Management.
- A function that returns `Access-Control-Expose-Headers` itself keeps its own value.
- A page of another port of this machine that is not listed gets no CORS headers, so the browser refuses its preflight and
  hides the answer. Its simple requests still run the function, as CORS never prevents that.
- A page that sends a token to a function with [`--auth require`](#require-a-token) needs its origin in `--cors` too.

### Require a token

`--auth require` takes the place of
[App Service authentication](https://learn.microsoft.com/azure/app-service/overview-authentication-authorization) with
**Require authentication** and **HTTP 401 Unauthorized**, so that a project needs no middleware of its own for local runs. It is
off by default. The runtime that starts the service must have the [Dataverse API](dataverse-api.md) on, whose authority
issues the tokens:

```yaml
dataverse: { enabled: true }
companionServices:
  - name: functions
    command:
      - '${paqviloNode}'
      - '${paqviloCli}'
      - mirage
      - functions-host
      - --app
      - functions/bin/Release/net10.0
      - --auth
      - require
      - --auth-audience
      - api://orders
```

- **What is refused.** A call without `Authorization: Bearer` gets 401 with `WWW-Authenticate: Bearer`, and the function does
  not run. The same goes for a token with another signature, issuer or audience, or outside its lifetime; `error_description`
  in that header then names the reason.
- **A token for a test.** [`simulator.applicationToken(appId)`](../../docs/public-api.md#call-as-a-registered-application)
  returns one without a secret.
- **What needs no token.** `/admin` (local tools only), the status page at `/` and the preflight of an origin in `--cors`.
  Timers and Service Bus triggers do not change.
- **Accepted tokens.** Only access tokens of the local authority, with its server time. Tokens of Microsoft Entra ID, ID
  tokens and session cookies are refused. An `https` or public address of the authority is another issuer: name it, for
  example `--auth-issuer https://127.0.0.1:9443` for `tlsPort: 9443`.
- **Audience.** In Azure the client ID of the app registration is accepted, and others that **Allowed token audiences** lists.
  The host does not know the registration: without `--auth-audience` it accepts every audience. List the client ID as
  well when clients use it.
- **Identity.** The function gets
  [`X-MS-CLIENT-PRINCIPAL`](https://learn.microsoft.com/azure/app-service/configure-authentication-user-identities),
  `X-MS-CLIENT-PRINCIPAL-ID` (`oid`), `X-MS-CLIENT-PRINCIPAL-NAME` (`upn`; none for an application) and
  `X-MS-CLIENT-PRINCIPAL-IDP` (`aad`), made from the token. `X-MS-TOKEN-AAD-*` headers are not set.
- **Forged identity.** With `--auth` the host first removes `X-MS-CLIENT-PRINCIPAL*` and `X-MS-TOKEN-*` headers of the
  caller, as Learn says that external requests cannot set the identity headers. Without `--auth` they reach the function
  unchanged, so a local test can still send them by hand to simulate a sign-in.
- **Not checked.** Function keys (`authLevel`), client applications, identities and tenants that App Service can limit with a
  403, and roles.

These parts are a local model that no recording confirms:

- The text of the challenge and the empty body of the 401.
- That the preflight is answered before authentication. Learn does not state the order. A browser sends no token with a
  preflight, so test this on the deployed app.
- The names in `claims`. Learn says that App Service renames some, but gives no full list. `tid` and `oid` get the long names
  that Learn shows, every other claim keeps its name in the token, `name_typ` is `name` and `role_typ` is `roles`. Code that
  reads another claim should accept both names.

The names `--auth*` exist only here. The host does not take `--enableAuth` of Core Tools.

## Dataverse connection strings

Functions that call `new ServiceClient(connectionString)` with `AuthType=ClientSecret` reach the local organization without
a change. As a companion service, set `serviceClient: true` and pass the
[local connection string](dataverse-api.md#serviceclient-with-a-connection-string) in `env`. If you start the host
yourself, name the Dataverse API: `--service-client http://127.0.0.1:9001`. The connection string in the environment or in
`local.settings.json` then needs `Url=http://127.0.0.1:9001` and an application of `dataverse.applications`.

## Service Bus

| Mode         | Default when                                                                        | Messages                                                     |
| ------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `runtime`    | The host is a companion of a runtime with [Azure endpoints](azure-sdk-endpoints.md) | Shared with plug-ins, flows, web hooks and other SDK clients |
| `in-process` | Otherwise                                                                           | Stay between the functions of this host, in memory           |

In `runtime` mode, triggers receive what any part of the runtime sends, and output bindings and SDK senders send there.
[Declare every queue and topic](azure-sdk-endpoints.md#service-bus-entities) that a trigger names. A missing one stops the
start with the name of the function. The declaration owns filters, delivery counts and lock times, so `--to` and
`--max-delivery-count` are refused. Messages survive a restart when the runtime has a state file.

A flow's `ContentData` arrives as the bytes that its base64 stands for, see
[queue message fields](messaging-and-outbox.md#queue-message-fields). A plug-in's post arrives as the JSON execution context.

The host renews message locks while a function runs, up to `maxAutoLockRenewalDuration` in `host.json` (5 minutes by
default). At a stop, functions get 2 seconds to finish. The messages of functions that are still running then return to
their queue. If the runtime's endpoint is gone, the host ends.

In both modes the host replaces the `ServiceBusClient` that the project registers in dependency injection. In `runtime` mode
it is a normal client, which also has receivers and processors. The project's `Azure.Messaging.ServiceBus` package must accept
`UseDevelopmentEmulator=true` in a connection string; version 7.20.1 does. A client that your code creates itself reads its
own setting. Point that setting at the runtime with `env: { ServiceBus: '${serviceBusConnectionString}' }`.

## Triggers

| Trigger or binding                     | Local behaviour                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `HttpTrigger`                          | `HttpRequestData` and the ASP.NET Core integration; route templates, methods and `routePrefix`   |
| `TimerTrigger`                         | Runs on request, or at the `--timer` interval. The schedule expression is not evaluated.         |
| `ServiceBusTrigger`                    | Queues, topic subscriptions and dead-letter queues; single messages and `IsBatched`              |
| `ServiceBusOutput`                     | One message, or one per array element                                                            |
| `ServiceBusClient`, `ServiceBusSender` | Clients registered in dependency injection send to the same queues, also in batches or scheduled |
| `ServiceBusMessageActions`             | Complete, abandon, defer, dead-letter and lock renewal                                           |

`host.json` supplies `extensions.http.routePrefix` and, under `extensions.serviceBus`, `autoCompleteMessages`,
`maxConcurrentCalls`, `maxMessageBatchSize` and `maxAutoLockRenewalDuration`. As in Core Tools, authorization levels are
listed but function keys are not checked, also with [`--auth require`](#require-a-token).

The port listens on `127.0.0.1` only. HTTP functions answer programs and web pages of this machine, such as the local
portal. Unlike Core Tools, the host answers 403 to a web page of another site, and to a host name other than `localhost`,
`127.0.0.1` or `[::1]`. To let a page of another site call a function, list its origin in `--cors` or in `Host.CORS` of
`local.settings.json`; `*` admits every site. A tunnel must send `localhost` as the host name. CORS headers come from the
same setting, so a portal page that reads the answer of a function needs [its origin there](#pages-of-the-portal) too. The `/admin` paths are
limited to local tools.

An interval never runs a timer function twice at once. When a run takes longer than the interval, the next run starts as soon
as it ends, as in Azure.

A message in a dead-letter queue stays there until a function completes it. A trigger on a dead-letter queue that keeps
failing therefore receives the same message again and again, and a drain does not become idle.

A function with another trigger or binding is reported and not started; the others run. Set
`AzureWebJobs.<name>.Disabled` to `true` to switch a function off.

## Run and observe functions

| Request                               | Result                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------- |
| `GET /admin/functions`                | Functions with their trigger, route and the reason one was not started                      |
| `POST /admin/functions/<name>`        | Starts a timer, or a Service Bus function with `{"input":"text"}` as its message; 202       |
| `POST /admin/drain?timeoutSeconds=60` | Answers 200 when no function runs and no message waits for one, or 504 after the timeout    |
| `GET /admin/drain`                    | The same report at once: `idle`, running functions, and messages per queue and subscription |
| `GET /admin/host/status`              | `state` and the worker's process ID                                                         |

The report also has `invocations`, the number of functions started so far. The timeout holds for reading the messages as
well: when it ends before they were read once, the 504 has no `entities`. `timeoutSeconds=0` reads once without waiting.

A test can call an HTTP function, post to `/admin/drain`, then check the outcome. An embedded runtime
waits for itself and all its Functions hosts together with
[`simulator.settle({ companions: true })`](../../docs/public-api.md#wait-for-the-runtime-and-its-functions-hosts). Scheduled, deferred and
dead-lettered messages are counted but do not hold a drain back. In `runtime` mode the drain covers the queues and
subscriptions of this project's triggers, also while another client holds their messages. These paths accept local tools
only and refuse pages of another origin.

A message your function leaves unsettled returns to its queue at once, without waiting for its lock to expire.

## Replace a service

Use an override to replace one registration, such as a clock or an external client, without changing the project. Create
a class library outside the project that references its assembly:

```csharp
public static class LocalOverrides
{
    public static void ConfigureLocalServices(IServiceCollection services) =>
        services.AddSingleton<IClock, FixedClock>();
}
```

Pass the built assembly with `--services`. The method runs after the project's own registrations, for both `HostBuilder`
and `FunctionsApplication.CreateBuilder`.

## Use another broker

The in-process dispatcher has no receivers: `CreateReceiver` and `CreateProcessor` throw `NotSupportedException`. Use
`runtime` mode for them. For a Service Bus emulator or your own broker, pass a module with `--broker`:

```js
export async function createDispatcher({ setting, maxDeliveryCount, filters, log, failed, signal }) {
  const connectionString = setting('ServiceBus');
  // Return { subscribe, send, settle, idle, close }, and optionally start and connectionString.
}
```

The project's own `ServiceBusClient` then stays as it is and connects to the address in its settings. If the broker returns
a `connectionString`, the host registers a client for it instead.

- Call `failed(error)` when the connection to the broker is lost; the host then ends. `signal` aborts when the host is
  stopped during its start.
- `start()` is called once, after every trigger has subscribed and the host answers.
- `subscribe({ queue, topic, subscription, connection, maxMessages, concurrency, renewMs, handler, failed })` calls
  `handler(messages)`. Each message has `lockToken`, `deliveryCount`, `sequenceNumber`, `enqueuedTime` and the decoded
  AMQP sections.
- `send(entity, messages, { connection })` accepts messages of output bindings.
- `settle(lockToken, action, details)` receives `complete`, `abandon`, `defer`, `deadLetter` or `renew`, and throws for an
  unknown lock.
- `idle()` returns `{ idle, entities }`.

## Limits

- Only the .NET isolated worker runs. Durable Functions, other triggers and bindings, Service Bus sessions, retry
  attributes and other languages do not.
- The in-process dispatcher keeps messages in memory and loses them when the host stops. Duplicate detection, message
  expiry, transactions and SQL filters are not applied. In `runtime` mode the
  [limits of the endpoint](azure-sdk-endpoints.md#limits) apply.
- Deploy to Azure to check App Service authentication, authorization keys, scaling, timeouts and schedules.
