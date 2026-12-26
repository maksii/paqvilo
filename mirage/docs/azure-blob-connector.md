# Azure Blob Storage actions in local flows

Mirage can run [Azure Blob Storage connector](https://learn.microsoft.com/en-us/connectors/azureblob/) actions against
a [local storage provider](storage-providers.md). Declare a connection for each storage account and container pair.
In the [deployment profile](deployment-profiles.md), use the connection ID as the reference's `ConnectionId`.

```yaml
defaults:
  mirage:
    connections:
      local-files:
        connector: shared_azureblob
        provider: azure-blob
        settings:
          parameters:
            account: examplefiles
            container: uploads
            storage: local
```

A standalone project uses `connections` at its root. The `storage` parameter names a configured storage provider.
`local` uses disk when the runtime has a state directory and memory otherwise. To run through Azurite, use the ID
of a configured loopback Azurite provider. The physical container comes from that provider's configuration.
Objects live under `workflow-blobs/<account>/<container>/` with case-preserving encoded segments. This separates flow
files from portal attachments, web files and Dataverse files. Connections using the same provider and pair share data.
Processes can reach the same files with an Azure SDK client through the [Azure SDK endpoints](azure-sdk-endpoints.md).

## Use in a flow

Every action takes a `dataset`. Use the account name, `AccountNameFromSettings` or the matching HTTPS endpoint
(`https://examplefiles.blob.core.windows.net/`). The endpoint is a label. Mirage never contacts it. Other datasets
return 403. Do not put credentials or SAS URLs in actions. The connection accepts only the three parameters above.

For example, set `CreateFile_V2` parameters to the following JSON and pass `@body('Upload')?['Id']` to
`GetFileContent_V2` as `id` when the create action is named `Upload`.

```json
{
  "dataset": "examplefiles",
  "folderPath": "/uploads/photos",
  "name": "Example.txt",
  "body": { "$content-type": "text/plain", "$content": "SGVsbG8=" }
}
```

| Operation                                        | Parameters beyond dataset                             | Local behaviour                                                                                |
| ------------------------------------------------ | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `CreateFile_V2`                                  | `folderPath`, `name`, `body`, optional `Content-Type` | Creates or replaces one file and returns metadata.                                             |
| `UpdateFile_V2`                                  | `id`, `body`, optional `Content-Type`                 | Requires an existing file.                                                                     |
| `GetFileContent_V2`, `GetFileContentByPath_V2`   | `id` or `path`, optional `inferContentType`           | Returns a binary envelope. Set inference to true to prefer the filename extension.             |
| `GetFileMetadata_V2`, `GetFileMetadataByPath_V2` | `id` or `path`                                        | Returns the file name, path, size, type, ETag and last modification time.                      |
| `CopyFile_V2`                                    | `source`, `destination`, optional `overwrite`         | Copies between paths in this container. A destination conflict fails unless overwrite is true. |
| `ListRootFolder_V4`                              | None                                                  | Lists only the container associated with this connection.                                      |
| `ListFolder_V4`                                  | `id`, optional `useFlatListing`                       | Returns a `value` array of immediate entries or all files below that path for flat listing.    |
| `DeleteFile_V2`                                  | `id`                                                  | Deletes an existing file and returns 204.                                                      |

## Send a file reference to a queue

Bind a second connection to [Azure Queue Storage](azure-queues.md). After a successful upload, set the
`PutMessage_V2` action's `message` to `@body('Upload')?['Path']` and use the same account in both connections.
The recipient can pass `MessageText` from the queue to `GetFileContentByPath_V2`. This keeps the file bytes out
of the queue. The connection still has to authorize the same account and container to read it.

## Local limits

These actions model the documented inputs with local response conventions. They have no hosted fidelity claim.
IDs and file locators are local paths, such as `/uploads/photos/Example.txt`. File names preserve case.
Paths reject empty interior segments, dot segments, control characters, backslashes, colons, queries and fragments.
The encoded storage key must fit 1,024 characters. Uploads accept UTF-8 strings, bytes or a canonical base64
`$content` envelope. Upload, copy and download each allow 4 MiB of file bytes. A flow also has
a 4 MiB serialized state limit. Base64 expands a 3 MiB file to 4 MiB before JSON overhead. Mirage rejects
oversized initial state before executing any actions. Only a portal flow consisting of a single Response
counts its already bounded request separately. Flows with file actions always count the input.
Results can still exceed the limit later in the run. A listing covers one provider page of up to
1,000 stored files. The list infers media types from file names. Use a metadata action for the stored type. A continuation or a request for sensitivity labels returns 501. Hosted opaque IDs, triggers,
cross-account transfers, SAS generation and storage tier changes require separate fixtures. Storage writes persist
independently of later flow actions.
