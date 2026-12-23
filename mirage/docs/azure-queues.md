# Azure Queue Storage actions in local flows

Bind an imported flow's [connection reference](deployment-profiles.md) to `orders`. This example uses a made-up
account and queue. A standalone project uses `connections` at its root.

```yaml
defaults:
  mirage:
    connections:
      orders:
        connector: shared_azurequeues
        provider: azure-queues
        settings:
          parameters:
            account: exampleorders
            queue: order-events
```

The [Azure Queues connector](https://learn.microsoft.com/en-us/connectors/azurequeues/) actions run against
organization state. Connections with the same account and queue share messages in that organization.
Processes can use the same queues through the [Azure SDK endpoints](azure-sdk-endpoints.md).
Every V2 action takes `storageAccountName`. Use `exampleorders` or `https://exampleorders.queue.core.windows.net/`
for this binding. The endpoint is a label. Mirage makes no network calls. Keep credentials and SAS URLs out of
the connection and action inputs. Older actions without the `_V2` suffix omit `storageAccountName`.

The actions take no part in the Dataverse transaction of the flow run. A change is committed when the action ends, and it
stays if the run fails afterwards.

## Send and acknowledge an event

1. Run `PutQueue_V2` with `queueName` set to `order-events`. Repeating this leaves existing messages intact.
   `ListQueues_V2` takes just the account and returns an array containing the bound queue's `Name` once created.
2. Use the following parameters for `PutMessage_V2`. Message text is a string of up to 64 KiB in UTF-8.
   Mirage leaves the text as supplied, including any Base64 encoding.
3. Run `GetMessages_V2` as an action named `receive`, using the same account and queue. Check that
   `@body('receive')?['QueueMessagesList']?['QueueMessage']` has at least one item before reading it.
   Each item carries `MessageText`, `MessageId`, `PopReceipt`, `InsertionTime`, `ExpirationTime` and `TimeNextVisible`.
4. After processing the first item successfully, call `DeleteMessage_V2` with the same account and queue,
   `messageId` set to `@first(body('receive')?['QueueMessagesList']?['QueueMessage'])?['MessageId']`
   and `popreceipt` set to `@first(body('receive')?['QueueMessagesList']?['QueueMessage'])?['PopReceipt']`.

```json
{
  "storageAccountName": "exampleorders",
  "queueName": "order-events",
  "message": "{\"id\":\"order-12\",\"eventType\":\"Example.OrderPlaced\",\"data\":{\"quantity\":2}}"
}
```

[Receiving](https://learn.microsoft.com/en-us/rest/api/storageservices/get-messages) hides each item for
`visibilitytimeout` seconds (default 30, range 1–604800). `numofmessages` defaults to one and accepts up to 32.
An undeleted message can be received again, replacing the receipt required for
[deletion](https://learn.microsoft.com/en-us/rest/api/storageservices/delete-message2).
Messages expire after seven days. Use invented payloads because local state and full traces can contain message text.

This models action behavior. It excludes polling triggers, automatic Event Grid delivery, Azure authentication,
secondary endpoints and hosted response verification. To exercise the local flow from the repository root,
run `node --test mirage/test/connector-azure-queues.test.mjs`.
