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

| Option                         | Meaning                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| `--app DIR`                    | Build output folder, which holds `worker.config.json`. Required.                           |
| `--port PORT`                  | Port of the HTTP triggers. Default: the `PORT` variable, else 7071; 0 chooses a free one   |
| `--timer NAME=INTERVAL`        | Run a timer function at an interval (`500ms`, `30s`, `5m`, `1h`). Repeatable.              |
| `--service-bus MODE`           | `runtime` or `in-process`. See [Service Bus](#service-bus).                                |
| `--to TOPIC/SUBSCRIPTION=TEXT` | In-process only: deliver messages whose `To` equals the text (case-sensitive). Repeatable. |
| `--max-delivery-count N`       | In-process only: deliveries before a message moves to the dead-letter queue. Default 10.   |
| `--services FILE`              | Assembly with [local service overrides](#replace-a-service).                               |
| `--broker FILE`                | Module that supplies [another broker](#use-another-broker).                                |

Settings come from the environment, then from `Values` in `local.settings.json`. Keep `CopyToOutputDirectory` set for
`host.json` and `local.settings.json`, as the project templates do. `Host.CORS` and `Host.CORSCredentials` apply. A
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
    command: [node, node_modules/paqvilo/bin/paqvilo.mjs, mirage, functions-host, --app, functions/bin/Release/net10.0]
    admin: false
    captureStderr: true
    logFile: true
    stdin: pipe
    outbound: loopback-only
    managedIdentity: true
    env: { OrdersStorage: '${storageConnectionString}' }
    environmentVariables: { sample_OrdersUrl: '${origin}/api/orders' }
```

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
listed but function keys are not checked.

The port listens on `127.0.0.1` only. HTTP functions answer programs and web pages of this machine, such as the local
portal. Unlike Core Tools, the host answers 403 to a web page of another site, and to a host name other than `localhost`,
`127.0.0.1` or `[::1]`. To let a page of another site call a function, list its origin in `Host.CORS` of
`local.settings.json`; `*` admits every site. A tunnel must send `localhost` as the host name. CORS headers come from the
same setting, so a portal page that reads the answer of a function needs its origin there too. The `/admin` paths are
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

A test can call an HTTP function, post to `/admin/drain`, then check the outcome. Scheduled, deferred and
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
- Deploy to Azure to check authorization keys, scaling, timeouts and schedules.
