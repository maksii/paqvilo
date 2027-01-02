# Storage providers

File bytes (Dataverse file and image columns, note and email attachment bodies, portal web files, portal attachments and
SharePoint documents) go through one small storage contract instead of the state file. The state keeps only keys.

| Provider                    | Module                              | What it is                                                                                   |
| --------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------- |
| `local-disk`                | `mirage/lib/storage-local-disk.mjs` | Real implementation, the default; content-addressed files under the state directory.         |
| in-memory                   | `mirage/lib/storage-memory.mjs`     | Real implementation used in place of `local-disk` when a runtime has no state directory.     |
| `azurite`                   | `mirage/lib/storage-azurite.mjs`    | Real Blob REST client for an Azurite you run; refuses non-loopback endpoints. Never started. |
| `pack:<packId>/<name>`      | your pack's `storageProviders`      | Your implementation, checked by the shared contract suite.                                   |
| Azure SDK clients           | [endpoints](azure-sdk-endpoints.md) | Loopback Blob, Queue and Table endpoints that serve these providers to other processes.      |
| Azure Storage, other clouds | none                                | Refused: every endpoint must be loopback.                                                    |

`mirage/lib/storage-provider.mjs` holds the contract (`ProviderError`, `validateKey`, `assertProvider`, `guardProvider`,
`createStorageRouter`, `STORAGE_OPERATIONS`); `storageSettings` validates the configuration; `runStorageContract` and
`STORAGE_CONTRACT_CASES` come from `paqvilo/mirage/testing`.

## Contract

A provider is an object with a `descriptor` (a [capability record](capabilities-and-preflight.md#capability-records)
whose `id` is the configured id) and the operations it declares:

| Member                                                                             | Semantics                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `put(key, body, { contentType, metadata, ifMatch, ifNoneMatch, blockId, signal })` | `body` is a Buffer or an AsyncIterable of Buffers. Atomic; returns `{ key, size, sha256, etag, version, lastModified, contentType, metadata }`. With `blockId` it stages a block.                                                |
| `commit(key, blockIds, options)`                                                   | Assembles staged blocks in the listed order (a block may repeat) and publishes them like `put`. The other staged blocks of the key are dropped.                                                                                  |
| `get(key, { range: { start, end }, ifNoneMatch, signal })`                         | Metadata plus `body` (AsyncIterable); `end` is inclusive. A matching `ifNoneMatch` answers `notModified: true`, `body: null`.                                                                                                    |
| `head(key)`                                                                        | Metadata, or `null`.                                                                                                                                                                                                             |
| `delete(key, { ifMatch })`                                                         | Idempotent; returns whether the object existed.                                                                                                                                                                                  |
| `list(prefix, { pageSize, continuation })`                                         | `{ items: [{ key, size, etag, lastModified }], continuation }`, sorted by key.                                                                                                                                                   |
| `sas(key, { permission: 'r' \| 'w' \| 'rw', expiresOn })`, `verifySas(url, opts)`  | Signed URL and its server-side check (`{ key, permission, expiresOn }`).                                                                                                                                                         |
| `close()`                                                                          | Releases handles; later calls answer `Unavailable`.                                                                                                                                                                              |
| `preflight({ signal, progress })` (optional)                                       | `{ ready, reason? }`. Without it the provider is reported declared (`placeholder`), never satisfied.                                                                                                                             |
| `readSync(key)` (optional)                                                         | The whole object as a Buffer, at once. A plug-in handler's `downloadFile` needs it. Local disk, in memory and Azurite have it.                                                                                                   |
| `putMany(objects)`, `deleteMany(items)` (optional)                                 | `put` for each `{ key, body, options }` of an iterable, and `delete` for each `{ key, ifMatch }`, in fewer writes. They answer the stored metadata, and the deleted keys. Local disk has them; other providers get single calls. |

**Preflight probes** run under an idle guard: a probe that makes no progress for 30 seconds
(`PREFLIGHT_IDLE_TIMEOUT_MS`) ends `unknown` with `PROVIDER_PREFLIGHT_TIMEOUT`; each `progress()` call restarts the
window, and `signal` aborts the work when the probe ends, after which `preflight` must settle. `ready: true` is
`satisfied`; `ready: false`, a throw or a refused connection is `missing` with the reason. The same rules apply to
[message providers](messaging-and-outbox.md#configuration-keys).

**Bodies**: `body` of `get` is a Node stream, a web stream or an async generator. A caller that does not read it to the end
ends it with `destroy()`, `cancel()` or `return()`, also before the first read. Release the file or connection behind it
then. `return()` on a generator that has not started runs none of its code, so open the file inside the generator.

**Errors** are `ProviderError` (a `DataError`) with `code`, HTTP `status`, the `provider` id and an optional
`diagnostic`: `NotFound` 404, `PreconditionFailed` 412, `Conflict` 409 (`ifNoneMatch: '*'` on an existing object),
`TooLarge` 413, `InvalidKey` 400, `InvalidRange` 416, `Unavailable` 503, `Unauthorized` 401, `Unsupported` 501. Messages
never contain a URL query, SAS signature, connection string or rejected key.

**Keys** match `[a-z0-9][a-z0-9-_./]{0,1023}` after lower-casing, with no leading `/` or `\`, no NUL and no `..`, `.` or
empty segment. `guardProvider` validates keys and list prefixes before the implementation sees them, answers
`Unsupported` for undeclared operations and maps connection failures to `Unavailable`; the router and the contract suite
always go through it.

## Local disk and in memory

`local-disk` keeps immutable content-addressed bytes in `objects/<sha256>` and an `index.json` of key → metadata.
Uploads stream to `tmp/` while hashing and are renamed into place; the index is written to a synced temporary file and
renamed. Blocks stage under `staging/`; deleting a key also discards its staged blocks, committed object or not. Every
path derives from digests or generated ids and is checked against the root; objects are opened with `O_NOFOLLOW` where
available. Unreferenced bytes are removed when their last key goes; `compact()` removes leftovers, by the whole names that this storage gives. SAS URLs are
HMAC-SHA256 signed with a per-process secret under `/_sas/storage/<id>/`. Its preflight is ready once the root opens.

The in-memory provider loses its bytes on restart. A runtime without a state directory (`dry-run`, or no state file)
creates every `local-disk` id, `local` included, as an in-memory provider under the same id, so every default route
stays ready. Every persistent level (`simulation`, `deep`, or no level) uses local disk under `<stateDirectory>/blobs`,
and the simulation report lists that directory as a target.

At `simulation` and `deep`, a note or attachment body of a table that a pack DATA file owns stays inline (base64) in the
DATA row up to 64 KiB of decoded bytes, so a committed DATA file reads on another machine; a larger body and every file
or image column lives in `<stateDirectory>/blobs`, and the row keeps only its internal `__blobkey`.

## Routes

| Route                    | Default  | Consumer                                                                                                             | Unset or unavailable                                                                 |
| ------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `dataverseFiles`         | `local`  | Dataverse file and image columns                                                                                     | bytes stay inline base64 in state                                                    |
| `annotations`            | `local`  | `annotation.documentbody`, `activitymimeattachment.body`, portal staged uploads                                      | bytes stay inline base64 in state                                                    |
| `portalWebFiles`         | `export` | Web files when the site setting `WebFiles/StorageLocation` is `AzureBlobStorage`                                     | 503 `WEBFILE_CLOUD_STORAGE_UNAVAILABLE`                                              |
| `portalCloudAttachments` | unset    | Portal form attachments when `FileStorage/CloudStorageAccount` is set; the [Azure file Web API](#azure-file-web-api) | the save fails with 500 `PROVIDER_ROUTE_MISSING`; the file API answers 400 `FU00007` |
| `sharepointDocuments`    | `local`  | [SharePoint documents](sharepoint.md)                                                                                | 501 `SharePointStorageNotConfigured`                                                 |

`createStorageRouter({ config, providers })` takes the `storageSettings()` output and the created providers.
`forRoute(name)` returns the guarded provider, `null` for `export`, throws `Unsupported` (`PROVIDER_ROUTE_MISSING`) for
an unset route and `Unavailable` (`PROVIDER_NOT_READY`) for a declared provider that was not created. `describe()` lists
each provider with its descriptor, readiness and routes. No route silently falls back to another place.

## Routing

The extension `dataverse-storage-routing` (installed after `dataverse-files`) takes the router from its `storage`
install option, else `api.providers.storage`; both hosts pass one.

| What                                                       | Provider key                                  | State keeps                                                                      |
| ---------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------- |
| File and image columns, temporary files (`dataverseFiles`) | `files/<fileId>`                              | `state.dataverse.files[fileId]` with metadata and `key`, no `data`               |
| Note and attachment bodies (`annotations`)                 | `annotations/<rowId>/<n>`, `n` grows per body | the row with a null body, its `filename`, `mimetype`, `filesize` and `__blobkey` |

- **Writes.** Uploads (`PATCH`, chunked, block messages, SAS) stage blocks in the provider and commit them, so a block
  upload is never joined in memory. After a refused commit the upload keeps all its blocks, with a provider and without one,
  also the ones that the commit did not name: send only the block to correct, and commit again. The sweep leaves them while
  the upload is open. A commit that leaves out staged blocks copies these to `<key>-rest` in the provider first, because
  `commit` drops them; that object goes when the upload is stored. Image values and note bodies on record writes are put in a `beforeWrite` hook; only
  canonical base64 moves. `MaxUploadFileSize` is checked first.
- **Reads.** Downloads, ranges and `DownloadBlock` read from the provider. A response that selects an image or note body
  reads it in the `project` hook, so Web API and SOAP answers are unchanged; `__blobkey` never appears in a response.
  `GetFileSasUrl` answers the provider's `sas()` URL.
- **Deletes and rollback.** The `put` happens before the row transaction. Keys a committed write replaced or released,
  and keys of deleted rows, are checked after commit; a key that no committed row or recycle-bin snapshot references is
  deleted with `ifMatch` on its ETag, so bytes put again under the same key survive. A reset or an import that fails
  keeps the bytes of the state it would have replaced. Bytes of another transaction that failed stay until the next
  sweep. A failed delete reports `STORAGE_DELETE_FAILED`. An upload holds its key until the write that owns it settles.
- **Sweep.** Lists `files/` and `annotations/`, removes file entries whose row is gone and deletes unreferenced objects
  (`STORAGE_SWEPT`). It runs at start, and after a reset or an import has committed. A start also removes what an
  interrupted process left in a local disk root. With an outbox it also runs `outbox.sweep()`
  ([outbox](messaging-and-outbox.md#outbox)).
- **Migration.** Install and reset move inline legacy bytes to the provider once, in one transaction written as a full
  checkpoint, and report `STORAGE_MIGRATED` with counts. A migrated state needs the same storage root to read its bytes
  back.
- **Missing objects.** At start and after reset the router checks every referenced key once and reports
  `STORAGE_OBJECTS_MISSING` (error). A missing object never fails a read: the body reads as `null` with
  `STORAGE_OBJECT_MISSING`, and a `$value` read answers 404 with that code. A key whose provider this runtime lacks
  answers 503 `StorageUnavailable`.
- **Administration writes.** `/_sim/api/records` writes the store directly, outside the record pipeline, so a body
  written there stays inline in state until the next start or reset moves it. Write through the Web API or the portal
  to route a body at once.
- **Code that reads rows directly** sees a null body and `__blobkey` (plug-ins and audit included) and reads the body
  with `attachmentBody(api, logical, row)`. `api.storageRouting` exposes `settle()`, `sweep()` and `diagnostics()`.

## Portal routes

- **Notes.** The notes service, `/_entity/annotation/<id>` and the portal Web API (`/_api/annotations`, entity,
  collection or `documentbody`) read routed bodies. A note body under `$expand` of another table is not read back.
- **Web files.** Set `WebFiles/StorageLocation` to `AzureBlobStorage` and seed route `portalWebFiles`.
  The web file's [Cloud Blob Address](https://learn.microsoft.com/power-pages/configure/web-files)
  (`adx_cloudblobaddress` or `mspp_cloudblobaddress`) names `<container>/<blob name>`. The record supplies the portal
  URL and access rules even when the export has no attachment. Mirage stores an addressed blob locally as
  `webfiles/by-address/<container>/<hex>`. Use `Buffer.from(blobName, 'utf8').toString('hex')` for the full name after
  the first slash, including any folders. This preserves case on lower-case providers. Enter a relative address up
  to 100 characters. URLs, query strings, fragments, backslashes and empty or dot segments are refused.
  Records with an attachment and no address keep the lower-case `webfiles/<webfileid>/<filename>` key. Neither an
  invalid address nor a missing object falls back to the export. These keys are local conventions.
- **Cloud attachments.** The form or step's attachment storage location selects Azure or Dataverse. With no explicit
  location, `FileStorage/CloudStorageAccount` selects cloud storage when set. The local provider represents the account.
  Mirage uses the [form or step container](https://learn.microsoft.com/power-pages/configure/enable-azure-storage)
  (`adx_containername` or `mspp_containername`), then `FileStorage/CloudStorageContainerName`, then `attachments`.
  An invalid container fails the save with `FormAttachmentContainerInvalid`. Mirage writes the file to
  `<container>/<uuid>/<file name>` before the record write, and the note is the placeholder `<name>.txt` whose body is
  `{ Name, Type, Size, Url }` with the provider key as `Url`. A failed save deletes the object again. Portal search
  never indexes such a placeholder body (it names a storage key): a body of exactly that shape, with `Url` a key
  `<container>/<guid>/<name>`, is recognised whatever the note's file name.
- **Staged uploads.** `/_api/file/InitializeFileUpload/note` and `/_api/file/UploadFileBlock/note` stage blocks on route
  `annotations` under `staged/<id>`; the form save reads and deletes the object. The pending-upload list is
  process-local: at most 50 uploads, each for one hour, and a restart discards it. The next upload request after that
  hour deletes the key of an abandoned upload, which discards its blocks ([Azurite](#azurite) keeps them). Blocks of
  uploads that a restart cuts off stay in the provider's staging area.
- **Azure file Web API.** See [below](#azure-file-web-api).

## Web file CDN

Mirage can model a warm [Power Pages CDN](https://learn.microsoft.com/en-us/power-pages/configure/configure-cdn)
on loopback. To reproduce a site's observed configuration, add the following to its portal entry.

```yaml
observed:
  siteVisibility: public
  contentDeliveryNetwork: enabled
```

Request an exported image twice as an anonymous visitor. Use two direct HTTP requests without cache
directives so the browser cache cannot answer first. The second response has `X-Cache: TCP_HIT` and
`Age` in seconds. A source reload (`await simulator.reload()`) purges the local cache. In watch mode
this can happen automatically after an edit. Use `watch: false` to check stale file behavior.

The documented default extensions are `css js png svg jpg ico woff2 gif ttf woff eot otf tts jpeg 7z mp3 mp4`.
The export's `ContentDeliveryNetwork/FileExtensions` setting replaces that list. Mirage accepts extension names
separated by commas, semicolons or whitespace, with optional leading dots. The setting alone leaves caching off.

The cache stores only the original bytes of web files from the export or the `portalWebFiles` route.
It checks publication, access and edge rules on every request. Private sites, authenticated sessions,
preview requests and live mode bypass the cache. So do query strings, ranges, cache bypass directives and
[`settings.webFileCaching: revalidate`](http-headers.md#web-file-caching). Browser caching remains separate. Generated headers and script
debugging data belong to the current request.

The local policy uses a one-hour lifetime on the simulator clock, with at most 256 files and 32 MiB per
portal. It models a single cache. It excludes rendered pages, compiled code-site builds and browser
assets supplied by observed overrides. No Azure profile is created, changed or purged. Verify production
edge behavior separately.

### Azure Front Door static routing

For sites using the separate [Azure Front Door example for Power Pages](https://learn.microsoft.com/en-us/power-pages/configure/azure-front-door),
set `observed.contentDeliveryNetwork` to `azure-front-door-static` with public visibility.
This selects the example's static rule set. Keep `enabled` for the built-in Power Pages CDN above.

- Anonymous GET requests for web files at paths ending in `.css`, `.png`, `.jpg`, `.js`, `.svg`, `.woff` or
  `.ico` use the example's seven-day lifetime. This rule uses the request path as written and ignores
  `ContentDeliveryNetwork/FileExtensions`.
- The [Use Query String policy](https://learn.microsoft.com/en-us/azure/frontdoor/front-door-caching)
  gives `/site.css?v=1&theme=a` and `/site.css?theme=a&v=1` the same entry. Changing a value or adding a
  parameter creates a separate entry. The key stores a digest, with no raw query text. Reloading the portal
  clears all variants.
- Inspect `X-Cache` on two requests to the same file. Expect `TCP_MISS` followed by `TCP_HIT`.
  Rendered pages return `CONFIG_NOCACHE` and authenticated file reads return `PRIVATE_NOSTORE`.
  A warm file never skips access checks. The same local memory bounds and preview bypasses apply.

This local model keeps portal sessions on loopback. Custom domains, TLS, DNS, multi-region distribution,
chunked delivery and rule sets other than the example require a hosted check.

## Azure file Web API

The routes of [Use Web API to upload files to Azure Blob Storage](https://learn.microsoft.com/power-pages/configure/webapi-azure-blob)
answer locally (`lib/portal-file-api.mjs`); a `live` runtime forwards them with the rest of `/_api`. Bytes go to route
`portalCloudAttachments` as `<container>/<annotationid>/<file name>` (lower case).

| Route                                                                 | Answer                                                            |
| --------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `POST /_api/file/InitializeUpload/<table>(<id>)/blob`                 | 200 with the upload ID as bare text                               |
| `PUT /_api/file/UploadBlock/blob?offset=&fileSize=&chunkSize=&token=` | 204; the chunk is staged, and the file is committed once complete |
| `GET /_api/file/download/annotation(<id>)/blob/$value`                | 302 to a short-lived read URL; 200 with the bytes when SAS is off |
| `DELETE /_api/file/delete/annotation(<id>)/blob/$value`               | 204; the note and its file are deleted                            |

With `Site/FileManagement/EnableWebAPI` off, initialization returns the hosted HTML 500 error page. The block,
download and delete routes return 501 `FU0009` (Learn lists `FU00009`). With the API enabled but either
`BlobStorageAccountName` or `BlobStorageContainerName` missing, initialization also returns HTML 500. An unknown
upload token or note returns 404 `FU0002`. For known tokens and notes Mirage models `FU00022` from the documentation,
without a hosted recording of that case.

`SupportedFileType` (comma separated extensions) and `SupportedMimeType` (`;` separated) are required
(`FU00015`, `FU00016`) and checked against the file name
and the MIME type of its extension (`FU00004`, `FU00005`); `MaxFileSize` is in KB, default 1048576, capped at the
platform's 10 GB (`FU00006`).

Downloads follow `DownloadViaSASUri` (default true). The download route answers 302 to a read URL that stands in for the
Azure blob SAS URL: `/_api/file/sas/<container>/<annotationid>/<name>` on the portal origin, with the service SAS query
names `se` (expiry), `sp=r`, `sr=b`, `rscd` and `rsct` (the file name and type) and `sig`. A name
outside ASCII is in `rscd` as `filename*=UTF-8''`, because Azure cuts raw letters to one byte. It expires after
`DownloadSASUriExpiryTimeSpan`, a .NET TimeSpan (`[d.]hh:mm[:ss]` or whole days, default `00:10:00`); a value that is
not a positive span keeps the default and records `FILE_API_SETTING_INVALID`, and a longer one than 7 days is held at
7 days. The read URL answers as Azure Get Blob does: 200, or 206 with `Content-Range` for a `Range` or `x-ms-range` of
`bytes=<start>-[<end>]` (so a download can resume), and HEAD as Get Blob Properties does (the same checks and headers, the whole length, no body), with `Accept-Ranges`, `ETag` and `x-ms-blob-type`; errors are
Azure's XML body with `x-ms-error-code`: 403 `AuthenticationFailed` for a changed field, a wrong signature or an expired
URL, 404 `BlobNotFound` once the note and its file are deleted, 416 `InvalidRange` with `Content-Range: bytes */<size>`.
Unlike an Azure SAS, the signature also binds the URL to the visitor session and identity that asked for it: another
browser, another contact or a restarted runtime gets 403. A browser without a visitor session gets one with the
redirect. The 302 status and that binding are Mirage-own.

With `DownloadViaSASUri` `false` the portal streams the bytes itself, reading the blob `DownloadChunkSizeInKB` (default
4096, at most 100 MB) at a time. Each later read must see the first read's ETag, so a file replaced during the download
ends the response instead of joining two versions. The stream honours backpressure and stops reading the provider when
the client goes away.

Requests and permissions:

- `InitializeUpload` needs `x-ms-file-name` (`FU00008`) and `x-ms-file-size` (`FU00014`, 0 is `FU00001`), a record of
  the named table by logical name (`FU00002`), and the table permissions of the walk-through: Read and Append to on the
  record, Create, Append and Write on the note (`FU00003`). It creates the note `<file name>.azure.txt`
  (`application/octet-stream`) linked to the record, with an empty body and the note text `*WEB*`.
- The token is the ID of the note. There is no upload session, as recorded: `UploadBlock` also takes the ID of a finished
  upload or of a plain note, and another file name or size than `InitializeUpload` had. The note then becomes `<x-ms-file-name>.azure.txt`, and its body becomes the placeholder
  `{ Name, Type, Size, Url }` with the provider key as `Url`. Its note text and record stay. The earlier file is deleted.
- This was recorded for a signed-in contact with Read, Write and Append to on the table in Global scope and with Read,
  Write, Create, Append, Append to and Delete on its notes in Parent scope, each set in one table permission. Any other
  visitor can only send the file that its own `InitializeUpload` named; every other token, name or size answers
  `FU00010`, whether the note exists or not.
- Every chunk needs Read, Append and Write on the note and Read and Append to on its record (`FU00003`), whatever the
  token was used for before.
- `UploadBlock` takes `x-ms-file-name` (`FU00008`), `fileSize` (`FU00014`), `chunkSize` and the chunk in the body
  (`FU00001` when empty). A file type that the site does not accept answers `FU00021` and leaves the note. Without
  `chunkSize` the answer is the platform's HTML 500 page, also for an unknown token. `chunkSize` is at most 100 MB
  (`FU00013`).
- A chunk starts at a multiple of `chunkSize`, holds exactly `min(chunkSize, fileSize - offset)` bytes and keeps the first
  chunk's `chunkSize`. Chunks may arrive in any order, a repeated chunk replaces its staged block, and the file is
  committed when every chunk is staged. Until then a new file answers `FU00012` to a download. Each chunk of a new file
  updates the note (Write). A note that already has content changes only with the last chunk, so an upload left halfway
  keeps the earlier file.
- From its first chunk to its last, an upload is bound to the visitor session and identity, the `x-ms-file-name` and the
  `fileSize`; anything else answers `FU00010` ("Requested file is not available for uploadblock"). A new upload is bound
  to the visitor from `InitializeUpload` on. This binding is Mirage-own. Unfinished uploads are process-local: at most
  50, each ending one hour after its last chunk (the staged chunks are discarded, except that [Azurite](#azurite) keeps
  them; the note stays and takes the file again from its first chunk). A restart ends them.
- Download needs Read on the note, delete needs Read and Delete. Both accept only a note whose name ends in `.azure.txt`,
  whose note text starts with `*WEB*` and whose placeholder `Url` is stored under that note's own ID (`FU00010`
  otherwise). A plain note that `UploadBlock` turned into a file note is therefore refused until its note text has the
  mark, and so is a file note whose note text was changed. The finding
  `FILE_API_NOTE_MARK_MISSING` names such a note. Before the first chunk a download answers 404 `FU00012`, and delete removes the note. Delete removes
  the note first, then the object; a failed object delete reports `FILE_API_BLOB_DELETE_FAILED`.
- An unknown, malformed or missing note ID and another table in the route answer 404 `FU0002`. A note that belongs to no
  record answers 403 `FU0003` to the visitor described above, and to any other visitor as every note that the visitor
  cannot read (`FU00003` on download and delete).
- Writes carry the page's `__RequestVerificationToken`: a missing or refused token answers 401 `90040107`, as the portal
  Web API answers ([token failures](dataverse-parity.md#token-failures)).
- An account or container name that Azure would refuse, or no provider on `portalCloudAttachments`, is `FU00007`; an
  unauthorized provider is `FU00018`.

`FU0002`, `FU0003`, `FU0009`, `FU00010`, `FU00012` and `FU00021` are `{ "ErrorCode": "...", "Message": "..." }`, as
recorded. The other errors are `{ "error": { "code": "FU000xx", "message": "..." } }` with the documented status and
message. Refusals that Learn does not document use the second envelope and name their code in `X-Sim-Error-Code`: `FileBlockOffsetInvalid`,
`FileBlockSizeInvalid`, `FileBlockSizeInconsistent`, `FileBlockLengthInvalid`, `FileBlockCountExceeded` (50,000 chunks),
`FileNameInvalid` and 409 `FileUploadLimit`. `FU00011`, `FU00019` and `FU00020` describe Azure and tenant
conditions that have no local equivalent and are never answered. `FU00017` (a large file without chunks) is not answered
either, because a request without `chunkSize` gets the 500 page.

Learn documents the routes, settings, error table, permissions, `.azure.txt` name and the note updates per chunk.
The answers follow the recorded site. Two single-block text file recordings with SAS disabled returned a bare 36-character ID with
`text/html; charset=utf-8`, then 204 on upload and 200 on download. The note, its placeholder and the download
used `application/octet-stream`. Read the ID with `response.text()`. Mirage enforces the configured file and MIME allowlists, uses
local provider keys and applies the captured binary type to every admitted extension on the site.
Other file types, SAS and uploads in several chunks remain unverified on the hosted service.

## Configuration keys

`providers.storage` and `providers.routes` (the rest of `providers` is described in
[messaging and outbox](messaging-and-outbox.md#configuration-keys) and [configuration](../../docs/configuration.md)):

```yaml
providers:
  storage:
    local: { kind: local-disk, root: blobs } # root resolves under the state directory
    emulator:
      { kind: azurite, connectionString: env:AZURITE_CONNECTION, container: paqvilo-attachments, start: external }
  routes:
    portalCloudAttachments: emulator
```

| Key                             | Rule                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `storage.<id>`                  | id matches `[a-z][a-z0-9-]{0,63}`; `local` (`local-disk`) always exists                                                   |
| `storage.<id>.kind`             | `local-disk`, `azurite` or `pack:<packId>/<name>`; keys are strict per kind                                               |
| `storage.<id>.root`             | `local-disk` only; must stay inside the runtime's private state directory (checked the same way by the offline preflight) |
| `storage.<id>.connectionString` | `azurite` (required) and pack kinds; `env:NAME` only, a literal is rejected and never echoed                              |
| `storage.<id>.container`        | `azurite` (default `paqvilo`) and pack kinds; Blob container name rules                                                   |
| `storage.<id>.start`            | `azurite`; `external` only                                                                                                |
| `storage.<id>.timeoutMs`        | `azurite`; per request until the response headers arrive, 100 to 600000, default 30000                                    |
| `storage.<id>.options`          | pack kinds; a plain object passed to the factory                                                                          |
| `routes.<route>`                | a route above; a storage id, or `export` for `portalWebFiles` only                                                        |

## Pack storage providers

A `kind: 'pack:<packId>/<name>'` entry is created by that pack's `storageProviders.<name>` factory, called once per host
as `factory({ id, kind, settings, stateDirectory, clock, ids, own })`. Message providers and outbox observers follow the
same composition rules ([messaging and outbox](messaging-and-outbox.md#configuration-keys)).

- The factory is synchronous and returns a provider that passes the shape check with `descriptor.id` equal to the id;
  open connections on first use. A factory that throws, returns a promise or returns an invalid provider fails host
  start with `PROVIDER_FACTORY_FAILED` naming the pack.
- `own(resource)` registers something the factory opened (an object with optional `settle()` and `close()`). When
  composition fails, Mirage settles and closes, in reverse creation order, the instances created before the failure, the
  rejected instance (a promise once it resolves) and every owned resource. A rejected instance is never returned.
- A declared entry with no factory stays not ready: its routes answer `PROVIDER_NOT_READY`, `PROVIDER_NOT_REGISTERED` is
  reported and preflight lists `provider:storage/<id>` as missing.
- The host settles and closes providers in reverse creation order. Each provider is attempted separately; failures
  aggregate into `PROVIDER_SETTLE_FAILED` or `PROVIDER_CLOSE_FAILED`, and the next close retries only the providers
  whose close failed, without settling them again.

## Azurite

Core implements the contract against Azurite's Blob REST API with native `fetch` and
[Shared Key authorization](https://learn.microsoft.com/rest/api/storageservices/authorize-with-shared-key)
(`x-ms-version: 2021-08-06`), with no dependency. Paqvilo never starts Azurite; run it yourself, for example
`npx azurite --location .paqvilo/azurite`. Every `azurite` entry is created by core; a pack factory is not consulted.

- **Connection string.** `env:NAME` is read once when the host composes providers. Choose a name without the `PAQVILO_`
  prefix: the toolkit refuses any `PAQVILO_` variable it does not know (`Unknown setting <NAME>`, exit 2). Accepted forms:
  `UseDevelopmentStorage=true` (the documented `devstoreaccount1` at `http://127.0.0.1:10000/devstoreaccount1`) and
  `AccountName=…;AccountKey=…;BlobEndpoint=…`. A non-loopback endpoint is refused without network
  (`PROVIDER_NOT_LOOPBACK`). The account key never leaves the process's memory.
- **Synchronous read.** A plug-in handler's `downloadFile` blocks the runtime while a worker thread reads the object, at
  most `timeoutMs`. The worker reads the connection string from the process environment, so a provider that an embedding
  program gives another `env` has no `readSync`. An Azurite that runs in the runtime's own thread cannot answer.
- **Level.** `behaviour` with a usable connection string. Unset (`PROVIDER_SECRET_MISSING`), invalid
  (`PROVIDER_CONNECTION_STRING_INVALID`, `PROVIDER_ENDPOINT_INVALID`) or non-loopback makes it `contract`, and every
  operation answers 503 `Unavailable` with that reason. A request without response headers within `timeoutMs` answers
  `Unavailable` (`PROVIDER_UNREACHABLE`); a streamed download is not cut off after its headers.
- **Mapping.** `put` is Put Blob up to 4 MiB, else 4 MiB Put Block calls and Put Block List; `put` with `blockId` is Put
  Block and `commit` Put Block List; `get` is Get Blob with `x-ms-range`; `head` Get Blob Properties; `delete` Delete
  Blob; `list` List Blobs. The container is created on first write, and again once if a write answers
  `ContainerNotFound` (an in-memory Azurite restarted). `sas()` returns a service SAS that addresses Azurite directly.
- **Conditional and ranged reads.** For `ifNoneMatch: '*'`, Mirage uses Get Blob Properties to return `notModified`
  for an existing object and `NotFound` otherwise. Azurite 3.38.0 rejects the wildcard on Get Blob. It also returns an
  empty response for a range starting exactly at the object size. Mirage reports `InvalidRange` in that case.
- **Errors** map by status with `x-ms-error-code` as the diagnostic: 404 → `NotFound` (`PreconditionFailed` for a
  conditional write), 412 → `PreconditionFailed` (`Conflict` for `If-None-Match: *`), 409 → `Conflict`, 416 →
  `InvalidRange`, 401/403 → `Unauthorized`, 413 → `TooLarge`, 400 `InvalidBlockList` → `NotFound`, other 400 →
  `Unsupported`, anything else → `Unavailable`.
- **Preflight** sends an authorized List Containers and is ready only on 200 with an `EnumerationResults` body. The
  exported `preflight({ blobEndpoint })` is only an unauthenticated reachability probe. `health()` holds the last
  observed state, shown on the dashboard's Azurite node as `ready`, `error`, `missing` or `declared`.
- **Uncommitted blocks.** `delete` is Delete Blob only; for a key with staged blocks but no committed blob it answers
  `false` and the blocks stay in the service. Azure Storage garbage-collects uncommitted blocks when no Put Block or Put
  Block List follows within a week ([Put Block](https://learn.microsoft.com/rest/api/storageservices/put-block#remarks)),
  so an abandoned upload's blocks are removed by the service, not by Paqvilo. The local-disk and in-memory providers
  discard them on `delete`.
- **Differences.** Metadata names must be C# identifiers (else `InvalidKey`) and come back lower-case; `commit()`
  reports no `sha256`. Azurite itself differs from Azure Storage as
  [documented](https://learn.microsoft.com/azure/storage/common/storage-use-azurite#differences-between-azurite-and-azure-storage).

## Run the contract suite against your provider

```js
import test from 'node:test';
import { runStorageContract } from 'paqvilo/mirage/testing';
import { createInventedBlobStorage } from '../storage/blob.mjs';

runStorageContract(
  test,
  async (t) => {
    const storage = await createInventedBlobStorage({ container: `contract-${Date.now()}` });
    t.after(() => storage.close());
    return storage;
  },
  { label: 'project blob', skip: [] },
);
```

`makeProvider(t)` returns a fresh, empty provider; the `clock` option (default the system clock) sets SAS expiries.
`STORAGE_CONTRACT_CASES` names the cases (round trip, ranges, conditions, block commit, paging, SAS, key rejection, a 20
MiB stream, unavailability, preflight settling and more). Skip a case only when the provider does not declare its
operation. Core runs the suite against local disk, in-memory storage and the Azurite client (against the test-only
Shared Key-verifying fake `mirage/testing/azurite-fake.mjs`).
