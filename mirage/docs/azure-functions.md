# Azure Functions

`paqvilo mirage functions-host` runs a built .NET isolated-worker project locally, without Docker, Azure Functions Core
Tools or Azurite. Your own `Program.cs` starts unchanged. The host listens for its HTTP triggers, runs its timers and
passes Service Bus messages between its functions. It is opt-in: start it from a terminal, or let Mirage start it as a
[companion service](data-packs.md#companion-services).

You need the .NET SDK 10 or later, which compiles a small startup hook against your project's assemblies the first time.
This runs your code with your user account. The host does not restrict what the functions call.

## Start a project

Build the project, then pass its output folder:

```sh
dotnet build -c Release
npx --no-install paqvilo mirage functions-host --app bin/Release/net10.0
```

The host prints its address and each function. It listens on `127.0.0.1` only.

| Option                         | Meaning                                                                                  |
| ------------------------------ | ---------------------------------------------------------------------------------------- |
| `--app DIR`                    | Build output folder, which holds `worker.config.json`. Required.                         |
| `--port PORT`                  | Port of the HTTP triggers. Default: the `PORT` variable, else 7071; 0 chooses a free one |
| `--timer NAME=INTERVAL`        | Run a timer function at an interval (`500ms`, `30s`, `5m`, `1h`). Repeatable.            |
| `--to TOPIC/SUBSCRIPTION=TEXT` | Deliver only messages whose `To` equals the text (case-sensitive). Repeatable.           |
| `--max-delivery-count N`       | Deliveries before a message moves to the dead-letter queue. Default 10.                  |
| `--services FILE`              | Assembly with [local service overrides](#replace-a-service).                             |
| `--broker FILE`                | Module that supplies [another broker](#use-another-broker).                              |

Settings come from the environment, then from `Values` in `local.settings.json`. Keep `CopyToOutputDirectory` set for
`host.json` and `local.settings.json`, as the project templates do. `Host.CORS` and `Host.CORSCredentials` apply.

To run it with Mirage, add a companion service. Mirage chooses the port, waits until every function is loaded and stops
the worker with the runtime. The functions read the local addresses that every companion receives, such as
`MIRAGE_DATAVERSE_ORIGIN`. If `Program.cs` throws, `captureStderr` shows its error in the startup failure.

```yaml
companionServices:
  - name: functions
    command: [node, node_modules/paqvilo/bin/paqvilo.mjs, mirage, functions-host, --app, functions/bin/Release/net10.0]
    port: 0
    admin: false
    captureStderr: true
    environmentVariables: { sample_OrdersUrl: '${origin}/api/orders' }
```

## Triggers

| Trigger or binding                     | Local behaviour                                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `HttpTrigger`                          | `HttpRequestData` and the ASP.NET Core integration; route templates, methods and `routePrefix`             |
| `TimerTrigger`                         | Runs on request, or at the `--timer` interval. The schedule expression is not evaluated.                   |
| `ServiceBusTrigger`                    | Queues, topic subscriptions and dead-letter queues; single messages and `IsBatched`                        |
| `ServiceBusOutput`                     | One message, or one per array element                                                                      |
| `ServiceBusClient`, `ServiceBusSender` | Clients registered in dependency injection send to the same local dispatcher, also in batches or scheduled |
| `ServiceBusMessageActions`             | Complete, abandon, defer, dead-letter and lock renewal                                                     |

`host.json` supplies `extensions.http.routePrefix` and, under `extensions.serviceBus`, `autoCompleteMessages`,
`maxConcurrentCalls` and `maxMessageBatchSize`. As in Core Tools, authorization levels are listed but function keys are
not checked.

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
dead-lettered messages are counted but do not hold a drain back. These paths accept local tools only and refuse pages of
another origin.

A message your function leaves unsettled returns to its queue at once, because local locks do not expire.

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

The in-process dispatcher has no receivers: `CreateReceiver` and `CreateProcessor` throw `NotSupportedException`. To use a
Service Bus emulator or your own broker, pass a module with `--broker`:

```js
export async function createDispatcher({ setting, maxDeliveryCount, filters, log }) {
  const connectionString = setting('ServiceBus');
  // Return { subscribe, send, settle, idle, close }.
}
```

The project's own `ServiceBusClient` then stays as it is and connects to the address in its settings.

- `subscribe({ queue, topic, subscription, connection, maxMessages, concurrency, handler, failed })` calls
  `handler(messages)`. Each message has `lockToken`, `deliveryCount`, `sequenceNumber`, `enqueuedTime` and the decoded
  AMQP sections.
- `send(entity, messages, { connection })` accepts messages of output bindings.
- `settle(lockToken, action, details)` receives `complete`, `abandon`, `defer`, `deadLetter` or `renew`, and throws for an
  unknown lock.
- `idle()` returns `{ idle, entities }`.

## Limits

- Only the .NET isolated worker runs. Durable Functions, other triggers and bindings, Service Bus sessions, retry
  attributes and other languages do not.
- The dispatcher keeps messages in memory and loses them when the host stops. Duplicate detection, message expiry,
  transactions and SQL filters are not applied.
- Deploy to Azure to check authorization keys, scaling, timeouts and schedules.
