# Messaging and outbox

Messages that leave a Dataverse operation go to a message bus or the outbox. Each host builds both once and hands them
to the organization as `api.providers.messaging` and `api.providers.outbox`.

| Piece                             | What it is                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------- |
| Local queue bus (`local-queue`)   | In-process queue over store rows; the Service Bus stand-in. Always present.                 |
| Service Bus emulator bus          | AMQP 1.0 client for an emulator you run on loopback. Never started by Mirage.               |
| Pack bus (`pack:<packId>/<name>`) | Your pack's `messageProviders` implementation.                                              |
| Outbox                            | Capture only: email, Teams and Outlook messages are recorded for inspection and never sent. |
| Azure Service Bus, mail servers   | Refused: nothing contacts a non-loopback host.                                              |

The queue and outbox state are rows of internal tables (`paqvilo_queuemessage`, `paqvilo_queuesequence`,
`paqvilo_queuesession`, `paqvilo_queuerule`, `paqvilo_outboxentry`, plus the standard `flowrun` table), composed in the organization's startup transaction at every
simulation level and without an entity set, so the portal and Web API never route to them. At `dry-run`, or without a
state file, they work in memory and are lost when the runtime closes; use a persistent level and a state file when they
must survive a restart.

## Local message bus

The local bus works over the store. Each mutation is one journaled store transaction of its own. It never waits for a
running Dataverse transaction and stays when that one rolls back, as with Azure Service Bus. `{ nested: true }` joins the
caller's running transaction instead, so the message rolls back with it. Both keep one numbering per entity: messages that
join are numbered when their transaction commits. If a consumer and the transaction both change one message, the
transaction fails with HTTP 409.

| Operation                                                             | Behaviour                                                                                                                                                                                        |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `send(entity, body, { messageId, properties, scheduledEnqueueTime })` | JSON `body`, plain-value `properties`. A `messageId` already in the entity or its dead-letter queue returns that message with `duplicate: true`.                                                 |
| `receive(entity, { mode, maxMessages, waitMs })`                      | Due messages by `sequenceNumber`. `peekLock` locks each until `lockedUntil` (`lockDurationMs`, default 60 s); `receiveAndDelete` removes it. `waitMs` polls; a nested receive cannot wait (400). |
| `complete(lockToken)`                                                 | Removes the message; an expired or unknown lock fails `MessageLockLost` (410).                                                                                                                   |
| `abandon(lockToken, { reason })`                                      | Releases the lock; the message reappears after `retry.backoffMs`, or at once when declared.                                                                                                      |
| `deadLetter(lockToken, { reason, description })`                      | Moves the message to `<entity>/$deadletterqueue`.                                                                                                                                                |
| `peek(entity, { max })`, `stats(entity)`                              | Lists or counts messages by state: `active`, `locked`, `scheduled`, `deadLettered`.                                                                                                              |

- FIFO within one entity; entities are independent. An expired lock is released by the next `receive` on its entity and
  counts as an abandoned delivery: the message reappears after that attempt's `retry.backoffMs`. A declared queue or
  subscription has no redelivery backoff: its message reappears at once.
- `retry` is `{ maxAttempts, backoffMs, deadLetter }`, default `{ maxAttempts: 1, backoffMs: [], deadLetter: true }`. A
  message released after `maxAttempts` deliveries is dead-lettered with `MaxDeliveryCountExceeded`, or dropped with
  `deadLetter: false`.
- A `scheduledEnqueueTime` hides the message until due. Time comes from the injected clock, else the store's, so a
  test can move a fixed clock to expire locks and release scheduled messages.
- `queues` and `topics` declare entities with their own delivery limit, lock time, sessions and subscription filters:
  [Service Bus entities](azure-sdk-endpoints.md#service-bus-entities). An undeclared topic is one entity with one implicit
  subscription. Auto-forwarding is not modelled. The descriptor is `message-bus:local` at
  `behaviour`.
- Processes with an Azure SDK client can use the same entities through the
  [Service Bus endpoint](azure-sdk-endpoints.md).

## Queue message fields

Both built-in buses accept optional string fields `contentType`, `label`, `correlationId`, `to`, `replyTo`, `sessionId`
and `replyToSessionId` in the third argument to `send`. The [Service Bus connector](https://learn.microsoft.com/connectors/servicebus/) maps
`ContentType`, `Label`, `CorrelationId`, `To`, `ReplyTo`, `SessionId` and `ReplyToSessionId` on single and batch sends and
on peek-lock receives.
Application `Properties` can reuse the same names. The queue name determines delivery. Addresses are metadata and
Mirage does not send replies automatically. The connector has no topic actions, session actions or per-message expiry: it can
send to a queue that requires sessions, but not receive from it.

The local bus retains the fields across retries and dead-lettering. The administration preview masks credential text
in these fields. The emulator uses the corresponding [AMQP properties](https://learn.microsoft.com/azure/service-bus-messaging/service-bus-messages-payloads),
including the subject for `label`. Supply printable ASCII for `contentType`.

The connector uses the local bus, also when another provider is configured. Its `ContentData` is base64, as in Power
Automate:

- A flow reads the base64 of the exact body bytes, whoever sent the message. Use `base64ToString()` or `base64ToBinary()`.
- A flow writes base64, for example with `base64()`. Receivers get the decoded bytes.
- A file that another action answered, `{ "$content-type", "$content" }`, is sent as its bytes. Its content type is not
  taken over: set `ContentType`.
- Text that is not valid base64 is sent as it is. This keeps flows working that send plain text.
- Some plain text is also valid base64, for example `test`. With a text, JSON or XML `ContentType` it stays text when its
  decoded bytes are not UTF-8. Use `base64()` to be certain.

Names of declared queues, topics and subscriptions are found in any letter case. Names that are not declared are kept as
written.

## Service Bus emulator

A `servicebus-emulator` provider is a bus over the
[Azure Service Bus emulator](https://learn.microsoft.com/azure/service-bus-messaging/overview-emulator) at `behaviour`,
through a dependency-free AMQP 1.0 client: plain TCP to a loopback host, SASL PLAIN with the shared access key name and
key, one session, link credit. It has `send`, `receive`, `complete`, `abandon` and `deadLetter`:

- `send` writes a JSON data section for `application/json` (the default) and media types ending in `+json`.
  Other media types use an AMQP value section. `properties` become application properties and
  `scheduledEnqueueTime` the `x-opt-scheduled-enqueue-time` annotation. A message over 256 KB fails `TooLarge` before
  sending. `duplicate` is `null`: the broker drops duplicates silently.
- `receive` reads a queue, `<topic>/subscriptions/<name>` or a `/$deadletterqueue` sub-queue, returning what arrives
  within `waitMs` (`0` drains what is available now). `sequenceNumber`, `enqueuedTime` and `lockedUntil` come from the
  broker's annotations.
- `complete` settles accepted; `abandon` settles modified with delivery-failed (redelivered, then dead-lettered by the
  emulator at the entity's MaxDeliveryCount); `deadLetter` rejects with `com.microsoft:dead-letter`. A lock that is
  unknown, expired or from a lost connection answers 410 `MessageLockLost`; Service Bus has no link recovery.
- A missing entity fails `NotFound` (diagnostic `amqp:not-found`); a wrong key fails `Unauthorized`
  (`SASL_AUTH_FAILED`); a connection lost mid-send fails `AMQP_CONNECTION_CLOSED` and the next operation reconnects.
  Each protocol step waits at most 5 seconds.
- `nested` cannot join a store transaction: a send happens when called, and a rollback does not withdraw it.
- Not supported: `peek`, `stats`, sessions, deferral, lock renewal, AMQP WebSockets, JMS, CBS and partitioned entities.
  `GET /_sim/api/messages` reports counts and supports peeking for the local bus. Mapped external queues have
  `management: "external"` and no local counts. Use the provider's tools to inspect them.

The connection string is read from its `env:NAME` variable when a connection opens; the key goes only into the SASL
exchange and is never kept or reported. `preflight()` opens a fresh connection and attaches a sender link to every
entity that `providers.messaging.endpoints` maps to the provider, under the [idle guard](storage-providers.md#contract);
`provider:messaging/<id>` is `satisfied` on success and `missing` with the reason otherwise.

The [local service](operations.md#local-services) health check requires `UseDevelopmentEmulator=true`, an `sb://`
endpoint on a loopback host and a valid health port, then sends `GET /health` to that host on port 5300 without
redirects. It never throws and reports `SERVICEBUS_EMULATOR_CONNECTION_MISSING`, `_NOT_DEVELOPMENT`,
`_ENDPOINT_INVALID`, `_PORT_INVALID`, `_NOT_LOOPBACK`, `_UNREACHABLE` or `_UNHEALTHY`.

Emulator facts that affect tests: it runs as Docker containers (the emulator and SQL Server), which start only when
whoever runs them sets `ACCEPT_EULA=Y`, accepting the licence terms of the emulator and of SQL Server; entities come
from its `config.json` at container start and are lost on restart (Paqvilo's own job rows stay authoritative); one
namespace, 256 KB messages.

### Check against the real emulator

CI uses a loopback fake broker (`mirage/testing/amqp-fake-broker.mjs`) with its own codec. A real-emulator run is
manual:

1. Start the emulator as in [Test locally with the Service Bus
   emulator](https://learn.microsoft.com/azure/service-bus-messaging/test-locally-with-service-bus-emulator), with a
   `config.json` declaring your queue, topic and subscription.
2. Set a variable to the emulator connection string, for example
   `FX_SB=Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=<key>;UseDevelopmentEmulator=true;`.
3. Declare `providers.messaging.<id>: { kind: servicebus-emulator, connectionString: env:FX_SB }` and map an endpoint to
   `<id>/<queue>`.
4. Run preflight, then send, receive and complete through `providers.messaging.buses.<id>`.

## Configuration keys

Mirage validates `providers.messaging` and `providers.outbox` when the configuration loads; unknown keys are rejected
per kind, and the normalized result parses again unchanged. A refusal names the full key path, for example
`Unknown sites.example.mirage.providers.messaging.sb key 'retry' for kind servicebus-emulator` or
`sites.example.mirage.providers.messaging.sb.connectionString is required (env:NAME)`.

| Key                                          | Values                                                                                                                                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `providers.messaging.<id>.kind`              | Required: `local-queue`, `servicebus-emulator` or `pack:<packId>/<name>`. An undeclared `local` id is added as `local-queue` with the default retry.              |
| `providers.messaging.<id>.retry`             | `local-queue` and pack kinds: `maxAttempts` 1–100, `backoffMs` at most 32 delays of 0–86400000, `deadLetter`. Not for the emulator: its `config.json` owns those. |
| `providers.messaging.<id>.lockDurationMs`    | `local-queue` only; 1000–300000.                                                                                                                                  |
| `providers.messaging.<id>.queues`, `.topics` | `local-queue` only: [declared entities](azure-sdk-endpoints.md#service-bus-entities).                                                                             |
| `providers.messaging.<id>.connectionString`  | Required for `servicebus-emulator`; `env:NAME` only. The endpoint must be `sb://` on loopback with `UseDevelopmentEmulator=true`.                                 |
| `providers.messaging.<id>.amqpPort`          | `servicebus-emulator` only; default 5672. The port in `Endpoint` is the management port, not used for AMQP.                                                       |
| `providers.messaging.endpoints`              | `{ '<serviceendpoint id or name>': '<provider id>/<entity>' }`; the provider id must be declared.                                                                 |

`api.providers.messaging` is `{ bus, buses, settings, organizationUri }`: `bus` is the default (local) bus; `buses`
holds every declared provider by id (`local-queue` ids share the local table, a `servicebus-emulator` id is the core
AMQP bus unless a pack exports a `servicebus-emulator` factory); `settings` holds the `endpoints` map; `organizationUri`
is the Dataverse API origin, else the host's local origin.

A `pack:<packId>/<name>` entry is created by that pack's `messageProviders.<name>` factory as
`factory({ id, kind, settings, store, clock, ids, organizationUri, own })`, returning a bus with `send(entity, message)`
and optionally `preflight()`, under the composition rules of
[pack storage providers](storage-providers.md#pack-storage-providers). A declared provider with no factory reports
`PROVIDER_NOT_REGISTERED`, its endpoints resolve to no bus and preflight lists `provider:messaging/<id>` as missing.

## Outbox

The outbox captures messages as rows of `paqvilo_outboxentry` and keeps the newest `providers.outbox.retention` entries
(default 1,000, at most 1,000,000). The descriptor is `outbox:local` at `behaviour` with `fidelity: 'capture-only'`.
**The outbox never sends anything.**

`capture(entry, { nested })` takes `channel` (`email`, `teams`, `outlook` or `portal-email`), `from`, `to[]`, `cc[]`,
`bcc[]`, `subject`, `body`, `bodyType` (`text` or `html`), `attachments[]` (`{ name, contentType, content?, size? }`),
`correlationId`, `source` (`{ kind, id }`) and `state` (`queued` by default, `delivered` or `failed`).

- **Attachments.** With a storage provider, bytes are stored under `outbox/<entry id>/<n>` and the entry keeps
  `{ name, contentType, size, key }`; without one the entry keeps metadata only (`OUTBOX_ATTACHMENT_NOT_STORED`). A
  failed capture deletes its bytes; a nested capture defers its deletes to `state.simulator.outboxPendingDeletes`,
  which rolls back with the caller.
- **Reading.** `list({ correlationId, channel, since })`, `get(id)`; `markDelivered(id)` and `markFailed(id, reason)`
  move a `queued` entry once (else 409 `InvalidStateTransition`). Dropped entries take their bytes with them.
- **Sweep.** `sweep()` runs the deferred deletes and deletes listed `outbox/` objects that no entry references (with
  `ifMatch`), returning `{ deleted, pending }`. The [storage sweep](storage-providers.md#routing) calls it.
- **Observers.** `providers.outbox.kind: 'pack:<packId>'` adds that pack's `outboxHandlers` as observers:
  `factory({ name, clock, ids, own })` returns a function or `{ observe(entry), settle?(), close?() }`. An observer sees
  each entry after its transaction commits and cannot replace or veto it; its error is `OUTBOX_HANDLER_FAILED`. A
  `pack:` kind naming no pack with `outboxHandlers` fails host start with `PROVIDER_NOT_REGISTERED`.

### Connector send actions

The chat and mail actions in the table below only send. Mirage records them in the outbox by default, for a flow and for
a canvas or code app, with every deployment profile. This needs no connection, pack or credentials. **Nothing is sent**,
and Mirage opens no network connection for it. Read the entries with `GET /_sim/api/outbox?channel=teams`.

Most projects need no `connections` entry for these connectors. Add one in these cases:

- A pack serves the connector. Then nothing is captured by default. Name the pack with `provider: pack:<id>`, or choose
  the capture with `provider: outbox`.
- One connection must differ from the others, for example a pack for one mailbox and the outbox for the rest.

Before you add or keep an entry, check with the operation list or a flow run whether the flow already works without it.
An error that names an unbound connection reference means that the action also reads or waits, or that a pack serves the
connector.

```yaml
connections:
  shared_teams: { provider: outbox } # every connection of the connector
  x_mail: { provider: 'pack:contoso-mail' } # one connection reference, by its logical name
  6f1c0000000040008000000000000001: { provider: outbox } # one connection ID of a deployment profile
```

One entry is enough for all deployment profiles. When several match, the first one of this list decides, also when it does
not serve the action:

1. the connection ID that the deployment binds to the reference;
2. the logical name of the connection reference (case insensitive);
3. the connector ID.

| Connector          | Channel   | Actions (operation IDs)                                                                                                                                                                                                                                                                                                                                                     |
| ------------------ | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared_teams`     | `teams`   | `PostMessageToConversation`, `PostCardToConversation`, `ReplyWithMessageToConversation`, `ReplyWithCardToConversation`, `PostMessageToSelf`, `PostMessageToChannel`, `PostMessageToChannelV2`, `PostMessageToChannelV3`, `PostReplyToMessage`, `PostReplyToMessageV2`, `PostChannelNotification`, `PostUserNotification`, `PostChannelAdaptiveCard`, `PostUserAdaptiveCard` |
| `shared_office365` | `outlook` | `SendEmailV2`, `SendEmail`, `SharedMailboxSendEmailV2`, `SharedMailboxSendEmail`                                                                                                                                                                                                                                                                                            |
| `shared_outlook`   | `outlook` | `SendEmailV2`, `SendEmail`                                                                                                                                                                                                                                                                                                                                                  |
| `shared_sendmail`  | `email`   | `SendEmailV3`, `SendEmail`                                                                                                                                                                                                                                                                                                                                                  |

- **Teams.** `to` holds the chat recipients, or `<team id>/<channel id>` for a channel post. `from` is the "Post as"
  value. A card is stored as its JSON text. The action answers `{ id }` with the entry ID. What a hosted post answers is not
  recorded: a later step that reads another output, such as a message link, gets nothing.
- **Mail.** `to`, `cc` and `bcc` are split at `;` (the Mail connector also at `,`). Attachments follow the
  [attachment rules](#outbox). The action answers no content.
- **Parameters.** The names follow the connector reference. No recorded export confirms them for the deprecated actions,
  such as `SendEmail` or `PostMessageToChannel`. If a flow of yours uses other names, the send fails as described below.
- **Failures.** A send without a recipient, message or (mail) subject fails with 400 and records nothing.
- Other actions of these connectors stay unsupported and never answer by themselves: the ones that read, such as getting
  messages or listing channels, the ones that wait for a response, and every operation the table does not name. Mock or disable
  them, or serve them with a [pack connector](operations.md#connections-and-connectors).
- An entry joins the run's transaction, so a failed transaction records nothing.

### Email outbox

- `SendEmail` with `IssueSend` false captures an `email` entry `delivered`; with `IssueSend` true it is `queued`. Both
  run inside the message's transaction, so a rolled-back send captures nothing. `IssueSend` false on an email that is
  already sent changes nothing and captures no second entry. The entry's subject ends with the
  [tracking token](dataverse-api.md) that the send adds.
- Addresses come from the email's `sender`, `torecipients`, `cc`, `bcc` and its `activityparty` rows (participation
  types 1–4); the body is `description` as HTML; `source` is `{ kind: 'SendEmail', id }`; attachments are listed as
  `{ name, contentType, size, key: null }` and their bytes stay where the row's storage keeps them.
- `BackgroundSendEmail` marks the queued entries of the emails it returns `delivered`; the email rows keep Pending Send.
- `CreateAndSendNewEmail`, `SendEmailFromTemplate` and `SendTemplate` capture nothing. `SendEmailFromTemplate` sets the
  template's subject and text on its `Target` email, new or stored, and leaves it Pending Send; an email that is completed,
  canceled or sent is refused, because its subject and text cannot change (405 `0x8004023b`).

## Service endpoint delivery

How a plug-in step whose handler is a service endpoint delivers:

| Contract                                   | With a messaging provider                                                          | Without one                                                           |
| ------------------------------------------ | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 8 (Webhook)                                | POST to a loopback URL                                                             | the same                                                              |
| 2 (Queue), 5 (Topic), 6 (Queue Persistent) | `bus.send(entity, RemoteExecutionContext, { messageId: OperationId, properties })` | skipped with `WEBHOOK_NOT_DELIVERED`; an async job ends Canceled (32) |
| 7 (Event Hub), 9 (Event Grid)              | [Opt-in local JSON capture](#local-event-capture)                                  | skipped with `WEBHOOK_NOT_DELIVERED`, async job Canceled (32)         |
| Other contracts                            | skipped, async job Canceled (32)                                                   | the same                                                              |

- A skipped step's `WEBHOOK_NOT_DELIVERED` diagnostic and canceled job identify the contract number. They distinguish
  a missing messaging provider from a contract Mirage does not support.
- **Target.** `providers.messaging.endpoints` keyed by the endpoint's `serviceendpointid` (any case) or `name`;
  `<provider>/<entity>` picks `buses[provider]`, or the default bus when the provider is its id.
- **Properties.** `{ organizationUri, callingUser, initiatingUser, entity, requestName }`; these names may differ from
  the native listener's.
- **Synchronous steps.** On the local bus the message is sent `nested`, so it rolls back with a failed transaction. On
  the emulator it is sent when the step runs (a plug-in SDK call sends through the synchronous I/O bridge), and a later
  rollback records `SERVICE_ENDPOINT_SENT_BEFORE_ROLLBACK`. A message the bus would refuse (entity name, non-plain
  properties, `messageId` outside 1–128 characters) or a failed send fails the operation with "Endpoint unavailable"
  (400, `0x80040265`) and `SERVICE_ENDPOINT_SEND_FAILED`.
- **Asynchronous steps.** Sent after commit by the durable job: one message per committed event, none for a rolled-back
  write. The job ends Succeeded (30), or Failed when the send fails.
- **Unmapped queue and topic endpoints** raise `SERVICE_ENDPOINT_UNMAPPED` (id and name, never `authvalue`): a synchronous step fails
  the operation, an asynchronous job ends Failed (31).
- **TriggerServiceEndpointCheck** answers 204 for a mapped queue, topic or compatible event capture without sending
  anything. It probes a contract 8 endpoint only on a loopback URL and returns 400 for unsupported configurations.

### Explicit posts from CLR plug-ins

An [Azure-aware plug-in](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/write-custom-azure-aware-plugin)
can call [`IServiceEndpointNotificationService.Execute`](https://learn.microsoft.com/en-us/dotnet/api/microsoft.xrm.sdk.iserviceendpointnotificationservice.execute)
directly. To inspect Service Bus posts locally, register the plug-in and configure a
[`serviceendpoint` row](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/reference/entities/serviceendpoint)
with queue (2 or 6) or topic (5) and `messageformat=2` (JSON). Map its ID or name in
`providers.messaging.endpoints` to `local/<entity>`. For example, map `"Widget updates"` to `"local/updates"`
and inspect `GET /_sim/api/messages?entity=updates`. No separate service endpoint step is needed.

Each successful call returns `null` and captures a separate SDK execution context including the current shared
variables. Each call has its own message ID and retains the operation ID in the body. The local queue joins the
active store transaction for the plug-in or its asynchronous job. A rollback removes the messages with that
transaction. These are local persistence semantics. A hosted Service Bus post cannot be recalled on rollback.

Explicit Service Bus calls require the built-in local bus and an active store transaction. Unsupported mappings,
XML formats, two-way listeners and external buses fail the call. Mirage does not use the endpoint credentials,
deliver to cloud services, or reproduce Azure's transport retries. Loopback web hook calls keep their existing behavior.

### Local event capture

Map a registered step's service endpoint by name or ID in `providers.messaging.endpoints`. For example, the
following mappings capture two separate registrations on the built-in local bus.

```json
{
  "providers": {
    "messaging": {
      "endpoints": {
        "Widget changes": "local/event-grid/widgets",
        "Widget stream": "local/event-hub/widgets"
      }
    }
  }
}
```

Use a single name segment starting with a letter or digit after the prefix. Select the
[Dataverse service endpoint fields](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/reference/entities/serviceendpoint)
on the corresponding row.

| Contract | Fields            | Local message body                                                                                                                                                             |
| -------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 7        | `messageformat=2` | [Event Hubs](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/work-event-data-azure-event-hub-solution) JSON execution context                             |
| 9        | `schematype=1`    | One-element [Event Grid publisher array](https://learn.microsoft.com/en-us/azure/event-grid/event-schema) with the context in `data`                                           |
| 9        | `schematype=2`    | One [CloudEvents 1.0](https://learn.microsoft.com/en-us/azure/event-grid/cloud-event-schema) object with the context in `data` and content type `application/cloudevents+json` |

For contract 9, omit `messageformat` or set it to 2. Unsupported formats, missing schemas, mismatched prefixes and
other providers skip the step with `WEBHOOK_NOT_DELIVERED` and cancel asynchronous jobs. Endpoint URLs and
authentication fields are unused. Inspect the example captures at `GET /_sim/api/messages?entity=event-grid/widgets`
and `GET /_sim/api/messages?entity=event-hub/widgets`.

For contracts 7 and 9, the capture ID is `<OperationId>:<OwningExtension.Id>`. This keeps two registered steps on
the same operation distinct while deduplicating retries of each step. Event Grid uses that ID in the envelope.
The execution context retains its original operation ID.

Mirage uses the operation creation time, type `Dataverse.<MessageName>`, subject `/tables/<table>/<row-id>`
and CloudEvents source `/dataverse/<organization-id>` with unavailable identifiers omitted. This mapping is local
and has no verified native Dataverse capture. The local queue models publisher output only. It does not connect
to Azure, deliver subscriptions, generate Blob events, or implement partitions, consumer groups or checkpoints.

## `/_sim/` routes

Both hosts serve these routes; they inspect and purge the default bus only.

| Route                                                 | Answer                                                                                                                               |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /_sim/api/messages`                              | `{ configured, entities: [{ entity, stats }], endpoints }`: the entities in the table plus every mapped entity.                      |
| `GET /_sim/api/messages?entity=<name>[&max=]`         | `{ entity, messages }` from `peek` (`max` from 1, default 100, at most 1000); `<name>/$deadletterqueue` reads the dead-letter queue. |
| `DELETE /_sim/api/messages/<entity>`                  | `{ entity, purged }`. Needs the administration token in `x-sim-csrf` (fails closed with 403); 404 without a messaging provider.      |
| `GET /_sim/api/outbox?correlationId=&channel=&since=` | `{ configured, entries }`                                                                                                            |
| `GET /_sim/api/outbox?summary=1`                      | List with headers only (ID, recipients, subject, channel, time, state and correlation ID). Same filters as the full list.            |
| `GET /_sim/api/outbox/<id>`                           | One complete retained entry; 404 if it expired or was never retained.                                                                |

Every answer, and every flow-run answer, passes through `redactSecrets`: a key that, lower-cased and without
separators, ends in `authvalue`, `connectionstring`, `password`, `pwd`, `secret`, `token`, `apikey`, `authorization`,
`signature`, `cookie`, `saskey`, `sharedaccesskey`, `accountkey`, `primarykey`, `secondarykey`, `functionkey` or
`subscriptionkey`, or contains `functionskey`, has its value replaced with `[redacted]`, as does the `value` of a
`{ key, value }` pair whose `key` is credential-named. The bare field `key` and `sharedaccesskeyname` never match.
Free-text fields (`body`, `subject`, `message`, `description`, `reason` and similar) are also masked for embedded
connection strings, credential headers and the other credentials that [traces mask in
text](tracing.md#privacy-and-redaction).
