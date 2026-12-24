# Azure SDK endpoints

A runtime can open loopback endpoints for Blob, Queue and Table Storage and for Service Bus. Companion processes, such
as Azure Functions or worker services, then use the unmodified Azure SDK clients. The endpoints share their data with
local flows, web hooks and the [message bus](messaging-and-outbox.md). They need no Docker, Azurite or emulator and never
contact Azure. They are off by default.

## Turn them on

```yaml
defaults:
  mirage:
    providers:
      azureEndpoints: true
      messaging:
        local:
          kind: local-queue
          queues:
            orders: { maxDeliveryCount: 5 }
          topics:
            events:
              subscriptions:
                billing: { filters: [{ to: billing }] }
                audit: {}
```

To open the endpoints for some starts only, set `providers` in a
[startup profile](data-packs.md#startup-profiles). A profile can also switch them off with `azureEndpoints: false`.

A standalone project uses `providers` at its root. Both Power Pages and standalone runtimes support the setting. Portals
that share an organization share one set of endpoints.

| Key under `providers.azureEndpoints`              | Meaning                                                                                                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `key`                                             | `generated` (default) or `development`, the public keys of the Azure emulators. A literal key is refused.          |
| `storage`                                         | `false` turns the three storage endpoints off. `true` or an object keeps them on.                                  |
| `storage.account`                                 | Account name. Default: the account of your Azure connections when they agree on one, otherwise `devstoreaccount1`. |
| `storage.provider`                                | [Storage provider](storage-providers.md) for containers without a connection. Default `local`.                     |
| `storage.blobPort`, `.queuePort` and `.tablePort` | Fixed ports. `0` (default) picks a free port at each start.                                                        |
| `serviceBus`                                      | `false` turns the Service Bus endpoint off. `true` or an object keeps it on.                                       |
| `serviceBus.port`                                 | Fixed AMQP port. `0` (default) picks a free port at each start.                                                    |

Every listener binds to `127.0.0.1`. A port that is in use stops the start with a clear message.

## Connection strings

```text
DefaultEndpointsProtocol=http;AccountName=<account>;AccountKey=<key>;BlobEndpoint=http://127.0.0.1:<port>/<account>;QueueEndpoint=http://127.0.0.1:<port>/<account>;TableEndpoint=http://127.0.0.1:<port>/<account>;
Endpoint=sb://127.0.0.1:<port>;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=<key>;UseDevelopmentEmulator=true;
```

`UseDevelopmentEmulator=true` makes the Service Bus client use plain AMQP, as it does for Microsoft's emulator.

| Reader                 | Where                                                                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Companion service      | `MIRAGE_AZURE_STORAGE_CONNECTION_STRING` and `MIRAGE_SERVICEBUS_CONNECTION_STRING`, always set when the endpoints are on     |
| Companion `env`        | `${storageConnectionString}` and `${serviceBusConnectionString}`, for example `ORDERS_STORAGE: '${storageConnectionString}'` |
| Tests                  | `azureEndpoints.connectionStrings()` on the object that `createSimulator` returns                                            |
| Any other process      | Set `key: development` and fixed ports, then write the string into that process's local settings                             |
| `GET /_sim/api/status` | `providers.azureEndpoints` lists endpoints, accounts, entities and both strings with the keys replaced by `[redacted]`       |

Mirage masks the connection strings and their keys in the log file and the captured error output of a companion service.
With `outbound: loopback-only` a service still reaches the endpoints, because they listen on loopback.
The local [Azure Functions host](azure-functions.md#service-bus) connects its triggers and bindings by itself.

Generated keys are created once per state directory, in `azure-endpoints/keys.json`, readable by you only. Delete the
file while the runtime is stopped to get new keys. The `development` keys are public: any local process can use them.

The storage endpoints answer programs and web pages of this machine. A request under a host name other than `localhost`,
`127.0.0.1` or `[::1]`, or from a web page of another site, gets 403 `AuthorizationFailure`, also with a valid signature.
This includes a link in web mail: copy the address into the browser instead. The endpoints send no CORS
headers, so a script of a portal page cannot read their answers. Upload and download files through the
[portal](storage-providers.md#azure-file-web-api).

```csharp
var blobs = new BlobServiceClient(Environment.GetEnvironmentVariable("MIRAGE_AZURE_STORAGE_CONNECTION_STRING"));
await using var bus = new ServiceBusClient(Environment.GetEnvironmentVariable("MIRAGE_SERVICEBUS_CONNECTION_STRING"));
await bus.CreateSender("events").SendMessageAsync(new ServiceBusMessage("paid") { To = "billing" });
```

## State

Blob bytes live in the storage provider. Queue messages, table rows, Service Bus messages, container properties and
index tags live in the runtime state. With a state file everything survives a restart. **Reset** clears all of it and
keeps the keys. A runtime without a state file keeps data and keys in memory.

A start with the endpoints off, for example with another startup profile, keeps the data for the next start that opens
them. A reset during such a start clears the data too, except blobs in a storage provider that is not on local disk or
that this start does not declare.

As in Azure, these services take no part in a Dataverse transaction. A write commits and is saved at once, also while a
synchronous plug-in step waits for the program that writes. It stays when the step fails later, and requests see only
what is committed. A function or flow that such a message starts runs at once as well, but its writes to Dataverse rows
wait for the open transaction or fail with HTTP 409, as described in
[service callbacks](dataverse-plugins.md#service-callbacks-during-clr-execution).

A reset, an import or a preset replaces the services' data too. A write to the same data while one of them runs is lost.

## What works

| Service     | Supported                                                                                                                                                                                                                                                                               |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Blob        | Containers: create, exists, properties, metadata, list, delete. Block blobs: upload, staged blocks, ranged download, properties, HTTP headers, metadata, list with prefix and delimiter, delete. Index tags: on upload, set, get, find, and as a condition. ETag and date conditions.   |
| Queue       | Queues: create, metadata, list, delete. Messages: send, peek, receive, update, delete, clear, visibility timeout and time to live.                                                                                                                                                      |
| Table       | Tables: create, list, delete. Entities: insert, merge, replace, upsert, delete, get, `$filter`, `$select`, `$top`, continuation and entity group transactions.                                                                                                                          |
| Service Bus | Queues, topics, subscriptions with rules, sessions and dead-letter queues. Send, batch, schedule, cancel, peek, peek-lock, receive-and-delete, prefetch, complete, abandon, defer, dead-letter, lock renewal, time to live, duplicate detection, session state and the SDK's processor. |
| Sign-in     | Storage: Shared Key, account SAS and service SAS. Service Bus: SAS tokens through `$cbs` and SASL PLAIN.                                                                                                                                                                                |

Status codes, error codes, dead-letter reasons and lock rules follow results recorded from Azure with the .NET clients on
22 December 2026. The recording covers the cases in the tests, not every request. Sessions and rules follow Microsoft's
documentation and were not compared with Azure.

The clients for Node.js work too: `@azure/service-bus`, `@azure/storage-blob`, `@azure/storage-queue` and
`@azure/data-tables`. Create the storage clients with `fromConnectionString()`. `TableClient` and `TableServiceClient`
also need `{ allowInsecureConnection: true }`, because the endpoint uses HTTP.

## Service Bus entities

Declare queues and topics under a `local-queue` provider. An undeclared name answers `MessagingEntityNotFound`, except a
queue that `providers.messaging.endpoints` maps or that already holds messages.

| Key                                                   | Meaning                                                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `queues.<name>`, `topics.<name>.subscriptions.<name>` | `{}` takes every default.                                                                                    |
| `maxDeliveryCount`                                    | 1–2000, default 10. The next failed delivery moves the message to the dead-letter queue.                     |
| `lockDurationMs`                                      | 1000–300000. Default: the provider's `lockDurationMs`, 60 s.                                                 |
| `deadLetterOnExpiration`                              | `true` moves expired messages to the dead-letter queue. Otherwise they are removed.                          |
| `duplicateDetection`                                  | On a queue or topic. `true` drops a message whose ID the entity already holds.                               |
| `requiresSession`                                     | On a queue or subscription. `true` delivers messages by [session](#sessions).                                |
| `filters`                                             | 1–100 correlation filters on a subscription. One match is enough. Without filters it receives every message. |

A filter compares `to`, `label` (the subject), `correlationId`, `messageId`, `replyTo`, `contentType`, `sessionId`,
`replyToSessionId` and `properties`. Every field it names must be equal, including letter case. A topic drops a message
that no subscription matches.

### Rules

An SDK client can list, add and remove the rules of a subscription, for example with `CreateRuleManager`
([topic filters](https://learn.microsoft.com/azure/service-bus-messaging/topic-filters)):

- A rule has a correlation filter, a [SQL filter](https://learn.microsoft.com/azure/service-bus-messaging/service-bus-messaging-sql-filter)
  or a true or false filter, and optionally a
  [SQL action](https://learn.microsoft.com/azure/service-bus-messaging/service-bus-messaging-sql-rule-action).
- The declared filters are the rules `filter-1`, `filter-2` and so on. A subscription without filters has the rule `$Default`.
- The first change through a client replaces the declared filters of that subscription. **Reset** or a change of the
  declaration brings them back.
- Each matching rule with an action gives the subscription its own copy of the message with the property `RuleName`.
- A message for which a filter cannot be evaluated, for example text compared with a number, goes to the dead-letter
  queue of the subscription.

### Sessions

With `requiresSession: true` only one receiver at a time gets the messages that share a `SessionId`, in their order
([message sessions](https://learn.microsoft.com/azure/service-bus-messaging/message-sessions)):

- Accept one session by its ID, or the next one that has messages and no receiver.
- The lock belongs to the session and lasts `lockDurationMs`. Renew it for the session, not for a message.
- Session state survives until you clear it, also after a restart.
- A send without a `SessionId` to such a queue is refused. A subscription moves its copy to its dead-letter queue.
- A receiver without a session is refused, and so is a session receiver on an entity without `requiresSession`.

## Limits

- Not simulated for storage: leases, snapshots, versions, soft delete, copy, append and page blobs, blob batches, public
  access, stored access policies, changes of service properties, user delegation SAS, table SAS with key ranges, Entra
  sign-in and secondary endpoints. A request for one of them is refused.
- Not simulated for Service Bus: transactions, auto-forwarding, partitioned entities, the administration client, AMQP
  over WebSockets, TLS and Entra sign-in. A message can have up to 256 KiB. A transaction is refused with
  `amqp:not-implemented` and a message that names the feature.
- The Azure Functions host keeps blob leases in its `AzureWebJobsStorage` account, so that setting needs another store.
  Your own bindings and clients can use these endpoints.
- Queue message text keeps its carriage returns, except for Azure clients for Node.js, which read them as line feeds.
  Azure itself was not compared, and an XML parser can read CR LF as LF. Send the text as base64 when its exact bytes
  matter.
- A download link sets response headers with `rscd`, `rsct`, `rscc`, `rsce` and `rscl`. As in Azure, each UTF-16 unit of
  the value is cut to its low byte, so `ł` in a file name arrives as `B`. A value that then holds a control character
  other than a tab answers 400 `InvalidQueryParameterValue`, as for `ć`. Give a name outside Latin-1 percent-encoded in
  `filename*`:
  `attachment; filename="order.txt"; filename*=UTF-8''zam%C3%B3wienie%20%C5%82.txt`. Azure was recorded for `rscd` only.
- A blob name cannot have empty, `.` or `..` segments.
- Tags are searchable at once. In Azure the index follows a moment later.
- A deleted container, queue or table can be created again at once. Azure refuses this for a while.
- Duplicate detection compares with the messages that the entity still holds. It has no time window.
- Flow connectors keep their own documented limits, for example 4 MiB per file.

## In-process broker

Code in the same process can use the broker without a socket: `providers.messaging.broker` of the organization host,
created by `mirage/lib/service-bus-broker.mjs`. It is internal and may change. SDK clients and this API see the same
entities, messages and locks.

| Method                                                                   | Result                                                                                                                                                 |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `publish(entity, message or messages)`                                   | Sends one message, or a list in one transaction.                                                                                                       |
| `schedule(entity, message, time)`, `cancelScheduled(entity, ...numbers)` | Returns, or takes, sequence numbers.                                                                                                                   |
| `receive(entity, { mode, maxMessages, waitMs })`                         | Messages of a queue, `<topic>/subscriptions/<name>` or its `/$deadletterqueue`. `mode` is `peekLock` or `receiveAndDelete`.                            |
| `receiveDeferred(entity, numbers)`, `peek(entity, { max })`              | Deferred messages by number; messages without a lock.                                                                                                  |
| `complete`, `abandon`, `defer`, `deadLetter`, `renewLock`                | Take a lock token. `deadLetter` accepts `{ reason, description, properties }`. A lost lock fails `MessageLockLost`; `abandon` returns `false` instead. |
| `acceptSession(entity, { sessionId, waitMs })`                           | Locks a session, or the next one without `sessionId`. Pass its `lockToken` as `session` to `receive` and `receiveDeferred`; `peek` takes `sessionId`.  |
| `renewSession(token)`, `releaseSession(token)`                           | Extend or end the lock of a session. A lost lock fails `SessionLockLost`.                                                                              |
| `subscribe(entity, { mode, maxConcurrentCalls, handler })`               | Runs `handler(message, actions)`. A return completes the message and an error abandons it. Returns `{ close() }`.                                      |
| `idle(entities)`, `whenIdle({ entities, timeoutMs })`                    | Whether no message is due, locked or in a handler. The default is every subscribed entity.                                                             |

## Check with the SDKs

`node --test mirage/test-sdk/azure-clients/gate.test.mjs` runs the .NET clients `Azure.Storage.Blobs`,
`Azure.Storage.Queues`, `Azure.Data.Tables` and `Azure.Messaging.ServiceBus` against a real runtime, including a restart.
It needs the .NET SDK. `mirage/test/service-bus-node-client.test.mjs` sends the frames of the client for Node.js and needs nothing.
