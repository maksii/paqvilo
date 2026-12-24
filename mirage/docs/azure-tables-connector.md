# Azure Table Storage actions in local flows

Use the [Azure Table Storage connector](https://learn.microsoft.com/en-us/connectors/azuretables/) V2 action IDs
in a flow with `OpenApiConnection` actions. The following [deployment profile](deployment-profiles.md) binds one
synthetic table. In a standalone project, put `connections` at the root.

```yaml
defaults:
  mirage:
    connections:
      shared_azuretables:
        connector: shared_azuretables
        provider: azure-tables
        settings:
          parameters:
            account: samplefiles
            table: Events
```

Every action takes `storageAccountName` set to `samplefiles` or `https://samplefiles.table.core.windows.net/`.
The endpoint only identifies the account. Mirage makes no network requests and accepts no connection credentials.
Use synthetic values because local organization state and full traces can contain entity data. Connections to the
same account and case-insensitive table name in one organization share rows.

The actions take no part in the Dataverse transaction of the flow run. A change is committed when the action ends, and it
stays if the run fails afterwards.

## Record a portal event

1. Run `CreateTable_V2` once with the account and `TableName` set to `Events`. The other actions use `tableName`
   with a lowercase initial, except `GetTables_V2` which only needs the account and lists the bound table if present.
   Use `GetTable_V2` to retrieve its metadata.
2. Add this action named `insert`. Mirage uses the local `entity` object for the dynamic entity payload.
   A second insert with the same key pair returns 409.

```json
{
  "type": "OpenApiConnection",
  "inputs": {
    "host": { "apiId": "/apis/shared_azuretables", "operationId": "CreateEntity_V2" },
    "parameters": {
      "storageAccountName": "samplefiles",
      "tableName": "Events",
      "entity": { "PartitionKey": "portal", "RowKey": "001", "State": "open", "Count": 1 }
    }
  }
}
```

3. Run `MergeEntity_V2` with these parameters. A successful [merge](https://learn.microsoft.com/en-us/rest/api/storageservices/merge-entity)
   preserves `State` and returns 204 with the new ETag. Reusing the previous ETag returns 412 and leaves the row unchanged.

```json
{
  "storageAccountName": "samplefiles",
  "tableName": "Events",
  "PartitionKey": "portal",
  "RowKey": "001",
  "If-Match": "@body('insert')?['odata.etag']",
  "entity": { "Count": 2 }
}
```

4. Run `GetEntities_V2` with the account, table, `$filter` set to `PartitionKey eq 'portal' and Count ge 2` and
   `$select` set to `RowKey,State,Count`. Inspect `body.value` for the selected properties and `odata.etag`.
   Use `GetEntity_V2` with both case-sensitive keys for a single row.
5. Use `DeleteEntity_V2` with both keys to remove the row. `If-Match` is optional on delete. `DeleteTable_V2`
   removes the entire bound table and its rows.

`ReplaceEntity_V2` removes omitted properties. Both merge and replace require `If-Match` with the current ETag
or `*`. For unconditional upserts, pass both keys alongside `entity` to `InsertMergeEntity_V2` or
`InsertReplaceEntity_V2`. Every action can echo an optional `x-ms-client-request-id`.

## Local behavior

The [entity model](https://learn.microsoft.com/en-us/rest/api/storageservices/understanding-the-table-service-data-model)
supports strings, finite numbers and booleans. Mirage ignores null properties, sets `Timestamp` on writes and issues
opaque local ETags. Use ASCII identifiers for properties, up to 252 custom properties, 32,768 UTF-16 code units per
string and 1 MiB per serialized local row.

[Queries](https://learn.microsoft.com/en-us/rest/api/storageservices/querying-tables-and-entities) return rows ordered
by partition and row key. Use up to 15 column-to-literal comparisons with `eq`, `ne`, `lt`, `le`, `gt`, `ge`,
parentheses, `and`, `or` and `not`. Invalid filters, unsupported query functions and results over 1,000 rows
return 501. Narrow large queries with a filter. This provider excludes continuation tokens, batch operations,
typed EDM annotations, authentication and hosted envelope fidelity.

Processes can use the same tables, with continuation, batches and typed values, through the
[Azure SDK endpoints](azure-sdk-endpoints.md).

Run `node --test mirage/test/connector-azure-tables.test.mjs` from the repository root to exercise the HTTP-triggered flow.
