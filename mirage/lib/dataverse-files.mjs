import { assertAttachmentSize, assertExtensionAllowed } from './platform-settings.mjs';
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_SESSIONS } from './dataverse-settings.mjs';
import { assertQueryNames } from './dataverse-query-names.mjs';
import { assertSelectExpandText } from './dataverse-route-options.mjs';
// Simulated Dataverse file and image columns: single and chunked uploads, ranged
// downloads, the block messages, and image value rules on record writes.
// Upload sessions live in memory, so a restart drops in-flight uploads.
// Bytes: with a storage route (setFileStorage, set by dataverse-storage-routing.mjs) entries keep `key` (files/<fileId>) and the
// provider holds the bytes; without one they stay in state JSON as base64 `data`.
import { randomBytes, createHash, createHmac, timingSafeEqual, randomInt } from 'node:crypto';
import { systemClock, systemIds } from './runtime-clock.mjs';
import { underPlatformMessage } from './plugin-operation-context.mjs';
import { DataError } from './data-error.mjs';
import { releaseBody } from './storage-provider.mjs';
import {
  canonicalKey,
  contextUrl,
  JSON_CONTENT_TYPE,
  missingKeyError,
  parseDataverseRoute,
  parseKey,
  preferenceApplied,
} from './dataverse-odata.mjs';
import { formattedValue, guidKey } from './dataverse-values.mjs';
import { columnsOf, fileColumn, kindOf } from './dataverse-file-columns.mjs';
import { isElastic } from './dataverse-elastic.mjs';
import { contentDisposition, fileColumnDisposition, fileColumnNameHeader } from './response-headers.mjs';
import { authorizeGrant, validateServiceProfile } from './local-organization-service.mjs';
import { denied as fieldDenied } from './dataverse-fls.mjs';
import { FORMATTED } from './webapi-format.mjs';
import { jpegThumbnail } from './portal-jpeg.mjs';
import { base64Fault } from './dataverse-primitive-reader.mjs';
import { lexicalNumeric } from './exact-numeric.mjs';
import { pngThumbnail } from './portal-png.mjs';
import { bmpThumbnail, gifThumbnail } from './portal-image-formats.mjs';
import { unmatchedMediaMessage } from './dataverse-payload-reader.mjs';

export { columnsOf };
export { fileColumnKind } from './dataverse-file-columns.mjs';

const CHUNK_SIZE = 4194304;
// The size from which a whole file download is streamed without a Content-Length: live cov8b-writes/1797669594674
// writes.r8b-download-size.65536.value had one, .1048576.value and the larger ones none (sizes between were not recorded).
const STREAMED_FROM = 1048576;
const UNNAMED = 'Untitled.txt';
const UNDECRYPTED_INNER = '0x80040216';
// A file's $value takes no write: the reader finds no media type for its byte stream (live cov-writes
// writes.method-patch-file-value and writes.method-delete-file-value), answered as plain JSON while the answer is written:
// one request id, no service-protection headers (dataverse-odata.mjs errorStage).
const valueWriteError = () =>
  new DataError(unmatchedMediaMessage('application/octet-stream'), 400, 'InvalidRequest', {
    innerCode: '0x80060888',
    contentType: 'application/json',
    stage: 'writer',
  });
const BLOCK_LIMIT = 4194304; // A block of 4 MB is taken, one byte more is not (live cov3-writes writes.blocks-upload-*-4mb).
const BLOCK_ID_LIMIT = 64;
const DEFAULT_MAX_KB = { file: 32768, image: 10240 };
const CRM = 'Microsoft.Dynamics.CRM.';
const FILE_SIZE_INNER = '0x80044a02';
const IMAGE_INNER = '0x80072553';
const NON_PRIMARY_INNER = '0x80090487';
const MISSING_INNER = '0x80040217';
// The table name a block download's missing row names (live operations-actions *BlocksDownload.absent).
const NOT_FOUND_NAMES = { annotation: 'Annotation' };
// A file id that names no file (live operations-actions DeleteFile.absent).
const missingFile = (id) => missing(`Entity 'fileattachment' With Id = ${id} Does Not Exist`);
const RANGE_INNER = '0x80090000';
const BASE64_INNER = '0x80048d19';
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const MAGIC = [
  ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ['image/jpeg', [0xff, 0xd8, 0xff]],
  ['image/gif', [0x47, 0x49, 0x46, 0x38]],
  ['image/bmp', [0x42, 0x4d]],
];
const EXPOSE = 'x-ms-file-size, x-ms-file-name, mimetype';
const EXPOSE_RANGE = 'x-ms-file-size, x-ms-file-name, x-ms-chunk-size, mimetype';
// A full-size image also names its pixel size and colour depth (live cov2-writes-defs writes.tmpimage-full-download and
// .range, cov9-operations 1797672111399 r9-image-column-put-primary-full-and-size.upload.full).
const IMAGE_EXPOSE = 'x-ms-image-pixel-height, x-ms-image-pixel-width, x-ms-color-depth-bits';
const EXPOSE_FULL = `x-ms-file-size, x-ms-file-name, ${IMAGE_EXPOSE}, mimetype`;
const EXPOSE_FULL_RANGE = `x-ms-file-size, x-ms-file-name, x-ms-chunk-size, ${IMAGE_EXPOSE}, mimetype`;
const PNG_HEADER_BYTES = 26;
// Channels per PNG colour type (grey, RGB, palette, grey with alpha, RGBA).
const PNG_CHANNELS = new Map([
  [0, 1],
  [2, 3],
  [3, 1],
  [4, 2],
  [6, 4],
]);
// The geometry headers of a PNG from its IHDR chunk: a 1x1 RGBA image is 32 bits deep, an 8x8 RGB one 24 (the recorded
// uploads above). Another format names none.
function imageGeometry(bytes) {
  if (!bytes || bytes.length < PNG_HEADER_BYTES) return {};
  if (bytes.toString('latin1', 1, 4) !== 'PNG' || bytes.toString('latin1', 12, 16) !== 'IHDR') return {};
  const channels = PNG_CHANNELS.get(bytes[25]);
  if (!channels) return {};
  return {
    'x-ms-image-pixel-height': String(bytes.readUInt32BE(20)),
    'x-ms-image-pixel-width': String(bytes.readUInt32BE(16)),
    'x-ms-color-depth-bits': String(bytes[24] * channels),
  };
}
// A completed range session takes a new upload of the same column from its first chunk, into a file of its own (its id is
// drawn when that upload sends a chunk).
// A last chunk commits only a file whose announced total its blocks can hold: fewer blocks than that total takes chunks
// is a missing chunk (live cov8-writes writes.r8-chunked-upload-multi-chunk-206.out-of-order.0 and .reused.last; .gap and
// .overlap committed the blocks they held). The column limit counts the bytes held at the commit, never a chunk before it
// (live cov8-writes writes.r8-chunked-upload-over-column-limit: 206 for a 4 MB chunk on a 1 MB column, its last chunk refused;
// cov2-writes writes.chunk-final-over-max stored a last chunk that announced one byte over the limit).
function assertCommittable(kind, def, blocks, total, received) {
  if (blocks < Math.ceil(total / CHUNK_SIZE))
    throw invalid(
      'Commit file operation failed. Either the specified block list is invalid or some chunk(s) are missing to upload.',
      '0x80090006',
    );
  assertSize(kind, maxBytes(kind, def), received);
}
function restartSession(session) {
  Object.assign(session, { received: 0, chunks: new Map(), joined: null, fileId: undefined, key: undefined });
}
// CSDL for the six actions, so $metadata lists their parameters and response types.
const CSDL = {
  InitializeTemporaryFileBlocksUpload: `<ComplexType Name="InitializeTemporaryFileBlocksUploadResponse"><Property Name="FileContinuationToken" Type="Edm.String" /><Property Name="RecordId" Type="Edm.Guid" /></ComplexType><Action Name="InitializeTemporaryFileBlocksUpload"><Parameter Name="FileSize" Type="Edm.Int32" Nullable="false" /><Parameter Name="FileName" Type="Edm.String" Nullable="false" /><ReturnType Type="mscrm.InitializeTemporaryFileBlocksUploadResponse" Nullable="false" /></Action>`,
  InitializeFileBlocksUpload: `<ComplexType Name="InitializeFileBlocksUploadResponse">
  <Property Name="FileContinuationToken" Type="Edm.String" />
</ComplexType>
<Action Name="InitializeFileBlocksUpload">
  <Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" />
  <Parameter Name="FileAttributeName" Type="Edm.String" Nullable="false" />
  <Parameter Name="FileName" Type="Edm.String" />
  <ReturnType Type="mscrm.InitializeFileBlocksUploadResponse" Nullable="false" />
</Action>`,
  UploadBlock: `<Action Name="UploadBlock">
  <Parameter Name="BlockId" Type="Edm.String" Nullable="false" />
  <Parameter Name="BlockData" Type="Edm.Binary" Nullable="false" />
  <Parameter Name="FileContinuationToken" Type="Edm.String" Nullable="false" />
</Action>`,
  CommitFileBlocksUpload: `<ComplexType Name="CommitFileBlocksUploadResponse">
  <Property Name="FileId" Type="Edm.Guid" />
  <Property Name="FileSizeInBytes" Type="Edm.Int64" />
</ComplexType>
<Action Name="CommitFileBlocksUpload">
  <Parameter Name="FileName" Type="Edm.String" Nullable="false" />
  <Parameter Name="MimeType" Type="Edm.String" Nullable="false" />
  <Parameter Name="BlockList" Type="Collection(Edm.String)" Nullable="false" />
  <Parameter Name="FileContinuationToken" Type="Edm.String" Nullable="false" />
  <ReturnType Type="mscrm.CommitFileBlocksUploadResponse" Nullable="false" />
</Action>`,
  InitializeFileBlocksDownload: `<ComplexType Name="InitializeFileBlocksDownloadResponse">
  <Property Name="FileSizeInBytes" Type="Edm.Int64" />
  <Property Name="FileName" Type="Edm.String" />
  <Property Name="FileContinuationToken" Type="Edm.String" />
  <Property Name="IsChunkingSupported" Type="Edm.Boolean" />
</ComplexType>
<Action Name="InitializeFileBlocksDownload">
  <Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" />
  <Parameter Name="FileAttributeName" Type="Edm.String" Nullable="false" />
  <Parameter Name="DataSource" Type="Edm.String" />
  <ReturnType Type="mscrm.InitializeFileBlocksDownloadResponse" Nullable="false" />
</Action>`,
  DownloadBlock: `<ComplexType Name="DownloadBlockResponse">
  <Property Name="Data" Type="Edm.Binary" />
</ComplexType>
<Action Name="DownloadBlock">
  <Parameter Name="Offset" Type="Edm.Int64" Nullable="false" />
  <Parameter Name="BlockLength" Type="Edm.Int64" Nullable="false" />
  <Parameter Name="FileContinuationToken" Type="Edm.String" Nullable="false" />
  <ReturnType Type="mscrm.DownloadBlockResponse" Nullable="false" />
</Action>`,
  DeleteFile: `<Action Name="DeleteFile">
  <Parameter Name="FileId" Type="Edm.Guid" Nullable="false" />
</Action>`,
  // These response property sets follow the message documentation's summaries; the native CSDL may differ.
  InitializeAnnotationBlocksUpload: `<ComplexType Name="InitializeAnnotationBlocksUploadResponse">
  <Property Name="FileContinuationToken" Type="Edm.String" />
</ComplexType>
<Action Name="InitializeAnnotationBlocksUpload">
  <Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" />
  <ReturnType Type="mscrm.InitializeAnnotationBlocksUploadResponse" Nullable="false" />
</Action>`,
  InitializeAttachmentBlocksUpload: `<ComplexType Name="InitializeAttachmentBlocksUploadResponse">
  <Property Name="FileContinuationToken" Type="Edm.String" />
</ComplexType>
<Action Name="InitializeAttachmentBlocksUpload">
  <Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" />
  <ReturnType Type="mscrm.InitializeAttachmentBlocksUploadResponse" Nullable="false" />
</Action>`,
  CommitAnnotationBlocksUpload: `<ComplexType Name="CommitAnnotationBlocksUploadResponse">
  <Property Name="AnnotationId" Type="Edm.Guid" />
  <Property Name="FileSizeInBytes" Type="Edm.Int64" />
</ComplexType>
<Action Name="CommitAnnotationBlocksUpload">
  <Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" />
  <Parameter Name="BlockList" Type="Collection(Edm.String)" Nullable="false" />
  <Parameter Name="FileContinuationToken" Type="Edm.String" Nullable="false" />
  <ReturnType Type="mscrm.CommitAnnotationBlocksUploadResponse" Nullable="false" />
</Action>`,
  CommitAttachmentBlocksUpload: `<ComplexType Name="CommitAttachmentBlocksUploadResponse">
  <Property Name="ActivityMimeAttachmentId" Type="Edm.Guid" />
  <Property Name="FileSizeInBytes" Type="Edm.Int64" />
</ComplexType>
<Action Name="CommitAttachmentBlocksUpload">
  <Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" />
  <Parameter Name="BlockList" Type="Collection(Edm.String)" Nullable="false" />
  <Parameter Name="FileContinuationToken" Type="Edm.String" Nullable="false" />
  <ReturnType Type="mscrm.CommitAttachmentBlocksUploadResponse" Nullable="false" />
</Action>`,
  InitializeAnnotationBlocksDownload: `<ComplexType Name="InitializeAnnotationBlocksDownloadResponse">
  <Property Name="FileSizeInBytes" Type="Edm.Int64" />
  <Property Name="FileName" Type="Edm.String" />
  <Property Name="FileContinuationToken" Type="Edm.String" />
  <Property Name="IsChunkingSupported" Type="Edm.Boolean" />
</ComplexType>
<Action Name="InitializeAnnotationBlocksDownload">
  <Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" />
  <ReturnType Type="mscrm.InitializeAnnotationBlocksDownloadResponse" Nullable="false" />
</Action>`,
  InitializeAttachmentBlocksDownload: `<ComplexType Name="InitializeAttachmentBlocksDownloadResponse">
  <Property Name="FileSizeInBytes" Type="Edm.Int64" />
  <Property Name="FileName" Type="Edm.String" />
  <Property Name="FileContinuationToken" Type="Edm.String" />
  <Property Name="IsChunkingSupported" Type="Edm.Boolean" />
</ComplexType>
<Action Name="InitializeAttachmentBlocksDownload">
  <Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" />
  <ReturnType Type="mscrm.InitializeAttachmentBlocksDownloadResponse" Nullable="false" />
</Action>`,
};

const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });
const missing = (message) => new DataError(message, 404, 'NotFound', { innerCode: MISSING_INNER });
const BAD_TOKEN = 'Invalid FileContinuationToken provided';
const UNEXPECTED = 'An unexpected error occurred.';
// A number as .NET Convert.ToInt64 reads it: rounded half to even; anything else stays as it is for the caller to refuse.
function toInt64(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return number;
  const floor = Math.floor(number);
  const diff = number - floor;
  if (diff !== 0.5) return Math.round(number);
  return floor % 2 === 0 ? floor : floor + 1;
}
// FileAttributeName that names no file or image column: a column of another type is named invalid, an unknown one is
// the platform's attribute lookup refusal (live cov2-writes writes.blocks-init-upload-non-file-column and its .absent).
function notAFileColumn(mapping, name) {
  if (!Object.hasOwn(columnsOf(mapping), String(name)))
    return new DataError(
      `'${mapping.logicalName}' entity doesn't contain attribute with Name = '${name}' and NameMapping = 'Platform' (look up attribute by name is case-sensitive).`,
      400,
      'InvalidFetchXml',
      { innerCode: '0x80041103', entity: mapping.logicalName, attribute: name },
    );
  return invalid(`Invalid File Attribute Name: [${name}].`, '0x80090007');
}
// A provider write that fails answers the note path's storage failure; the provider's own error never reaches the response.
const storageWriteFailed = () =>
  new DataError(
    'The body could not be written to its storage provider; the write was rolled back.',
    503,
    'STORAGE_WRITE_FAILED',
  );
async function awaitStored(write, failure) {
  try {
    return await write();
  } catch {
    throw failure();
  }
}
const imageFailure = (logical, id, column) =>
  invalid(
    `Error occured when processing image. Reason: Update image properties failed for objectid: ${id}, logicalName: ${logical}, attribute: ${column}`,
    IMAGE_INNER,
  );
// Whole megabytes, rounded down (live cov2-writes-defs writes.image-upload-over-max-size.small-limit: 10 KB reads 0 MB).
const mb = (bytes) => Math.floor(bytes / 1048576);
const sameGuid = (a, b) => guidKey(a) != null && guidKey(a) === guidKey(b);
const header = (c, name) => {
  if (typeof c.headers?.get === 'function') return c.headers.get(name) ?? undefined;
  return Object.entries(c.headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
};
// Node decodes header bytes as latin1; a name a client sent as raw UTF-8 bytes is decoded back when it is valid UTF-8.
const utf8Header = (value) => {
  const text = String(value);
  // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
  if (!/[\x80-\xff]/.test(text) || /[^\x00-\xff]/.test(text)) return text;
  const decoded = Buffer.from(text, 'latin1').toString('utf8');
  return decoded.includes('\uFFFD') ? text : decoded;
};
// The Web API stores a header name's non-ASCII characters percent-encoded as UTF-8, whether the client sent UTF-8 or
// Latin-1 bytes (live cov5-cross cross.file-upload-header-raw-utf8-bytes and -latin1-bytes: Z%C3%BCrich.txt); a name from
// the query keeps them (cross.file-download-non-ascii-name). Internal callers pass the name as text.
const sentHeaderName = (c, value) => {
  const name = utf8Header(value);
  return c.dataverseHttpReader && !c.portal ? name.replace(/[\u0080-\u{10ffff}]/gu, encodeURIComponent) : name;
};
const mimeOf = (c) =>
  String(header(c, 'content-type') ?? '')
    .split(';')[0]
    .trim() || 'application/octet-stream';
// Small built-in map: a file column's mimetype comes from the file name's extension (native reports text/plain for .txt).
// ponytail: extensions outside this map fall back to the upload's content type, then application/octet-stream.
const MIME_BY_EXTENSION = {
  txt: 'text/plain',
  csv: 'text/csv',
  htm: 'text/html',
  html: 'text/html',
  css: 'text/css',
  js: 'application/javascript', // live cov6-writes writes.r6-file-column-blocked-extension.chunked.after.value
  json: 'application/json',
  xml: 'application/xml',
  pdf: 'application/pdf',
  zip: 'application/zip',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  md: 'text/markdown',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
};
// An image read that asks for the full-size image rather than the thumbnail.
const fullImageAsked = (c) => c.url.searchParams.get('size') === 'full';
/** The MIME type the built-in map gives a file name's extension, or null (file columns and the Azure file Web API). */
export const mimeOfName = (name) => {
  const text = String(name ?? '');
  const extension = text.includes('.') ? text.slice(text.lastIndexOf('.') + 1).toLowerCase() : '';
  return Object.hasOwn(MIME_BY_EXTENSION, extension) ? MIME_BY_EXTENSION[extension] : null;
};

const NOTE_TABLES = new Set(['annotation', 'activitymimeattachment']);
const mediaColumns = (mapping) =>
  Object.entries(columnsOf(mapping)).flatMap(([column, def]) => {
    const kind = kindOf(def);
    return kind ? [{ column, kind, def }] : [];
  });
const imageColumns = (mapping) => Object.entries(columnsOf(mapping)).filter(([, def]) => kindOf(def) === 'image');
// The columns a read derives from a file or an image column: a write may send them, and the service drops them (live
// cov-writes writes.post-readonly-file-image-parts).
const COMPANIONS = { file: ['_name'], image: ['_url', 'id', '_timestamp'] };
/** Whether name is a read-only companion of one of the table's file or image columns. */
export const isFileCompanion = (mapping, name) =>
  Object.entries(columnsOf(mapping)).some(([column, def]) =>
    (COMPANIONS[kindOf(def)] ?? []).some((suffix) => name === column + suffix),
  );
// Without an isPrimary flag, the column named entityimage or a table's only image is the primary one (live open30 row).
const isPrimary = (mapping, column, def) =>
  def?.isPrimary === true ||
  def?.columnMetadata?.isPrimaryImage === true ||
  column === 'entityimage' ||
  (def?.isPrimary == null && def?.columnMetadata?.isPrimaryImage !== false && imageColumns(mapping).length === 1);
// The column limit as each writer stores it: a project mapping's MaxSizeInKB, the metadata API's and a Solution's
// columnMetadata.maxSizeInKB (solution-schema reads it from the exported MaxValue), and a Solution column's own maxValue,
// the exported MaxValue of a file or image column (dec17-portal r7-spare-config-ab-1797662242300
// pages-client-upload-sizes:five-mb listed.a and listed.b: 5 MB into a column exported with MaxValue 1024 was refused and
// nothing was stored).
export const maxBytes = (kind, def) =>
  Number(
    def?.MaxSizeInKB ??
      def?.columnMetadata?.MaxSizeInKB ??
      def?.columnMetadata?.maxSizeInKB ??
      def?.maxValue ??
      DEFAULT_MAX_KB[kind],
  ) * 1024;

function assertSize(kind, limit, size) {
  if (size <= limit) return;
  if (kind === 'image') {
    throw invalid(
      `Error occured when processing image. Reason: File size is too big. MaxSize: ${mb(limit)} MB, Uploaded filesize: ${mb(size)} MB.`,
      IMAGE_INNER,
    );
  }
  throw invalid('Attachment file size is too big.', FILE_SIZE_INNER);
}

function sniffImage(bytes) {
  return MAGIC.find(([, signature]) => signature.every((byte, i) => bytes[i] === byte))?.[0] ?? null;
}

// Validates one column's file (its size and first bytes) and returns the entry without its bytes; the caller stores them.
function prepared({
  logical,
  id = null,
  column,
  kind,
  def,
  name,
  size,
  head,
  mimeType,
  now = Date.now(),
  sized = true,
}) {
  if (sized) assertSize(kind, maxBytes(kind, def), size);
  const detected = kind === 'image' ? sniffImage(head) : null;
  if (kind === 'image' && !detected) throw imageFailure(logical, id, column);
  return {
    entity: logical,
    recordId: id,
    column,
    name: name || column,
    mimeType: detected ?? mimeOfName(name) ?? mimeType ?? 'application/octet-stream',
    size,
    createdOn: new Date(now).toISOString(),
    ticks: imageTicks(now),
    // An image stored while its column keeps full images keeps its full image after the column stops (live cov9-operations
    // 1797672111399 r9-image-column-put-primary-full-and-size.full-off.full answered the upload).
    ...(kind === 'image' && def?.canStoreFullImage === true ? { full: true } : {}),
  };
}
// The moment of an image in .NET ticks: 100 ns steps, below the millisecond too (live q17w-s7 s.mediaapply.apply.7).
const imageTicks = (ms) =>
  String((BigInt(Math.floor(ms)) + EPOCH_TICKS) * 10_000n + ((process.hrtime.bigint() / 100n) % 10_000n));

const filesOf = (store) => {
  store.state.dataverse ??= {};
  store.state.dataverse.files ??= {};
  return store.state.dataverse.files;
};
const filesRead = (store) => store.state.dataverse?.files ?? {};
// Whether a stored file is the one of this row and column. A file without a row yet (a temporary upload, an image of a row
// that is being created) belongs to the row that names it.
const ownedBy = (entry, mapping, column, id) =>
  (entry.entity == null || entry.entity === mapping.logicalName) &&
  (entry.column == null || entry.column === column) &&
  (entry.entity == null || entry.recordId == null || sameGuid(entry.recordId, id));
/** The stored file or image of a row's column, or null: a row never answers the file of another row. */
const heldFile = (store, mapping, row, column) => {
  const entry = row?.[column] ? filesRead(store)[row[column]] : null;
  return entry && ownedBy(entry, mapping, column, row[mapping.idColumn]) ? entry : null;
};

// ---- Storage routes
// api -> { files, annotations, released(keys) }: guarded providers for the dataverseFiles and annotations routes, and the
// routing module's post-commit release (it deletes the keys no committed row references).
const storageByApi = new WeakMap();
// The open upload and download sessions of each store, by their token.
const sessionsByStore = new WeakMap();
/** Whether a text is the continuation token of an open file session. */
export const isUploadToken = (store, text) => sessionsByStore.get(store)?.has(text) === true;
/** Routes this api's file bytes through storage providers; null keeps them in state as base64. */
export function setFileStorage(api, storage) {
  if (storage) storageByApi.set(api, storage);
  else storageByApi.delete(api);
}
export const fileKey = (fileId) => `files/${String(fileId).toLowerCase()}`;
export const ATTACHMENT_COLUMNS = Object.freeze({ annotation: 'documentbody', activitymimeattachment: 'body' });
const BLOB_KEY = /^annotations\/([0-9a-f-]{36})\/(\d+)$/;
/** The provider key of a note or attachment row's bytes, only when it is the row's own key (annotations/<rowId>/<n>). */
export function blobKeyOf(logical, row) {
  const match = BLOB_KEY.exec(String(row?.__blobkey ?? ''));
  const idColumn = logical === 'annotation' ? 'annotationid' : 'activitymimeattachmentid';
  return match && match[1] === guidKey(row[idColumn]) ? row.__blobkey : null; // NOSONAR: optional chaining would change the false/null result
}

/** The storage keys a row holds: files/<fileId> per file or image column, and a note or attachment row's own blob key. */
export function storedKeysOf(store, logical, row) {
  let mapping;
  try {
    mapping = store.resolveMapping(logical);
  } catch {
    return [];
  }
  const keys = Object.entries(columnsOf(mapping))
    .filter(([, def]) => kindOf(def))
    .map(([column]) => guidKey(row?.[column]))
    .filter(Boolean)
    .map(fileKey);
  const blob = ATTACHMENT_COLUMNS[mapping.logicalName] ? blobKeyOf(mapping.logicalName, row) : null;
  return blob ? [...keys, blob] : keys;
}

// Only compact base64 has a fixed mapping from byte offsets to character offsets. Check once per unchanged
// file or session. Legacy data with whitespace or other ignored characters still uses Node's permissive decoder.
const compactValues = new WeakMap();
function compactBase64(entry) {
  const data = entry.data;
  if (compactValues.get(entry) === data) return true;
  if (typeof data !== 'string' || !BASE64.test(data)) {
    compactValues.delete(entry);
    return false;
  }
  compactValues.set(entry, data);
  return true;
}

function storedSize(entry) {
  if (entry.data == null) return entry.size;
  return compactBase64(entry)
    ? Buffer.byteLength(entry.data, 'base64')
    : Buffer.from(String(entry.data), 'base64').length;
}

/** Reads stored bytes (a file entry, or { key } of a provider object), optionally one inclusive byte range. */
export async function readStoredBytes(api, entry, range) {
  if (entry?.data != null) {
    if (range && range.start >= 0 && range.end >= range.start && compactBase64(entry)) {
      // Decode complete quartets around the requested bytes, then trim at most two bytes on either side.
      const first = Math.floor(range.start / 3) * 4;
      const last = Math.ceil((range.end + 1) / 3) * 4;
      const offset = range.start % 3;
      const decoded = Buffer.from(entry.data.slice(first, last), 'base64');
      return decoded.subarray(offset, offset + (range.end - range.start + 1));
    }
    const all = Buffer.from(String(entry.data), 'base64');
    return range ? all.subarray(range.start, range.end + 1) : all;
  }
  const storage = storageByApi.get(api);
  const provider = String(entry?.key ?? '').startsWith('annotations/') ? storage?.annotations : storage?.files;
  if (!entry?.key || !provider)
    throw new DataError(
      'The file bytes are held by a storage provider this runtime does not have.',
      503,
      'StorageUnavailable',
    );
  const { body } = await provider.get(entry.key, range ? { range } : {});
  // ponytail: responses are Buffers, so a download is buffered once; stream when routes answer AsyncIterable bodies.
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

// A project hook cannot await, so it puts a per-request marker string in the column (deferBytes) and the wrapped
// api.records.handle replaces each marker in the response with the loaded base64 before it answers; the records layer copies
// rows after projection, so only a value survives. A caller that bypasses the handler gets null for the column.
const PENDING = Symbol('pendingBytes');
const THUMBNAILS = {
  'image/png': pngThumbnail,
  'image/jpeg': jpegThumbnail,
  'image/gif': gifThumbnail,
  'image/bmp': bmpThumbnail,
};
/** The value a Target shows for an image that a write without a byte removed: an empty byte array. */
const NO_BYTES = { $type: 'Bytes', value: '' };
/** The thumbnail the platform makes of an image, or null for a type it keeps as it is. */
const thumbnailOf = (type, bytes) => (Object.hasOwn(THUMBNAILS, type) ? THUMBNAILS[type](bytes) : null);
/** True when an image as a row answers it and one in base64 read the same. */
export async function sameImage(c, held, b) {
  const load = c?.[PENDING]?.loads.get(held);
  const a = load ? await load() : held;
  if (a == null) return false;
  const [one, two] = [a, b].map((text) => {
    const bytes = Buffer.from(text, 'base64');
    return thumbnailOf(sniffImage(bytes), bytes) ?? bytes;
  });
  return one.equals(two);
}
// The ticks of 0001-01-01 to 1970-01-01 in milliseconds: an image is stamped in .NET ticks.
const EPOCH_TICKS = 62_135_596_800_000n;
// The parts of one image as Dataverse answers them.
function partsOf(mapping, column, fileId, entry, rowId) {
  const ticks = entry.ticks ?? String((BigInt(Date.parse(entry.createdOn)) + EPOCH_TICKS) * 10_000n);
  return {
    [`${column}id`]: entry.imageId ?? fileId,
    [`${column}_timestamp`]: lexicalNumeric(Number(ticks), ticks),
    [`${column}_url`]: `/Image/download.aspx?Entity=${mapping.logicalName}&Attribute=${column}&Id=${rowId}&Timestamp=${ticks}`,
  };
}
/** A write of a file or an image takes no column list; an image's own text is read first (live open44 write.*.image.*). */
export function assertUploadOptions(c, kind) {
  const option = ['$select', '$expand'].find((name) => c.url.searchParams.has(name));
  if (!option) return;
  const fault = kind === 'image' && typeof c.body?.value === 'string' ? base64Fault(c.body.value) : null;
  if (fault) throw new DataError(fault, 500, 'InternalError', { innerCode: '0x0' });
  throw new DataError(`Invalid parameter [${option}] provided in request URL.`, 400, 'InvalidRequest', {
    innerCode: '0x80090003',
  });
}
/** Adds the parts of its images to a row a direct query reads; null for a table without images (live open31). */
export function imageParts(store, mapping) {
  const images = imageColumns(mapping);
  if (!images.length) return null;
  const files = filesRead(store);
  return (row) => {
    let out = row;
    for (const [column] of images) {
      const entry = files[row[column]];
      if (entry) out = { ...out, ...partsOf(mapping, column, row[column], entry, row[mapping.idColumn]) };
    }
    return out;
  };
}
export function deferBytes(c, target, column, load) {
  const pending = c?.[PENDING];
  if (!pending) {
    target[column] = null;
    return;
  }
  const marker = `${pending.nonce}:${pending.loads.size}`;
  pending.loads.set(marker, load);
  target[column] = marker;
}
function replaceMarkers(value, loaded) {
  if (Array.isArray(value))
    value.forEach((item, i) => {
      if (typeof item === 'string' && loaded.has(item)) value[i] = loaded.get(item);
      else replaceMarkers(item, loaded);
    });
  else if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && loaded.has(item)) value[key] = loaded.get(item);
      else replaceMarkers(item, loaded);
    }
  }
}
/** Wraps api.records.handle once so deferred bytes are read before the response leaves (Web API, SOAP, TDS and internal callers). */
export function hydrateResponses(api) {
  const records = api.records;
  if (typeof records?.handle !== 'function' || records[PENDING]) return;
  const handle = records.handle;
  records[PENDING] = true;
  records.handle = async (ctx) => {
    const pending = { nonce: `\u0000paqvilo-bytes:${randomBytes(9).toString('base64url')}`, loads: new Map() };
    const result = await handle.call(records, { ...ctx, [PENDING]: pending });
    if (!pending.loads.size) return result;
    const loaded = new Map(await Promise.all([...pending.loads].map(async ([marker, load]) => [marker, await load()])));
    // A raw value ($value) is the whole body; a file whose bytes are gone reads as null, which has no content.
    if (typeof result?.body === 'string' && loaded.has(result.body)) {
      const text = loaded.get(result.body);
      return text == null ? { status: 204 } : { ...result, body: text };
    }
    replaceMarkers(result?.body, loaded);
    return result;
  };
}

function recordOf(store, mapping, id) {
  const row = store.tableRows(mapping.logicalName).find((r) => sameGuid(r[mapping.idColumn], id));
  if (!row) throw missing(`${mapping.logicalName} With Id = ${id} Does Not Exist`);
  return row;
}

// A commit whose Target is a row of a table without the note's filesize column is refused by that column's lookup (live
// cov5-writes writes.r5-annotation-blocks-commit-other-target named pqwp_probe and wrote nothing).
function assertTargetTakesFile(store, target, logical) {
  const type = String(target?.['@odata.type'] ?? '').replace(/^#?Microsoft\.Dynamics\.CRM\./, '');
  if (!type || type === logical) return;
  let mapping;
  try {
    mapping = store.resolveMapping(type);
  } catch (error) {
    if (error?.code === 'UnknownEntity') return;
    throw error;
  }
  if (!Object.hasOwn(columnsOf(mapping), 'filesize')) throw notAFileColumn(mapping, 'filesize');
}
// fresh: the table whose row a block upload creates, whose Target may leave the id out (the service gives one: live cov9-writes/
// 1797673579065 writes.r9-attachment-blocks-round-trip, Learn's InitializeAttachmentBlocksUpload Target with no id).
function targetOf(store, target, fresh = null) {
  const type = String(target?.['@odata.type'] ?? '').replace(/^#?Microsoft\.Dynamics\.CRM\./, '');
  if (!type && (typeof target === 'string' || typeof target?.['@odata.id'] === 'string')) {
    const path = (typeof target === 'string' ? target : target['@odata.id'])
      .replace(/^https?:\/\/[^/]+/i, '')
      .replace(/^\/?api\/data\/v\d+\.\d+\//i, '')
      .replace(/^\//, '');
    const match = /^([a-z_]\w*)\(([0-9a-f-]{36})\)$/i.exec(path);
    if (!match || !guidKey(match[2])) throw invalid('Target must identify a record by its primary key.');
    return { mapping: store.resolveMapping(match[1]), id: match[2] };
  }
  if (!type) throw invalid('Target must be an entity reference with @odata.type.');
  const mapping = store.resolveMapping(type);
  const id = target[mapping.idColumn];
  if (guidKey(id) == null && !(fresh && mapping.logicalName === fresh && id == null))
    throw invalid(`Target ${mapping.logicalName} must carry ${mapping.idColumn}.`);
  return { mapping, id };
}

// Where the binary reader of a file column stops on a body without a content type (live cov-writes
// writes.file-upload-no-content-type).
const BINARY_READ_STACK =
  '\r\n   at Microsoft.OData.ODataMessageReader.GetContentTypeHeader(ODataPayloadKind[] payloadKinds)' +
  '\r\n   at Microsoft.OData.ODataMessageReader.ReadFromInput[T](Func`2 readFunc, ODataPayloadKind[] payloadKinds)' +
  '\r\n   at Microsoft.AspNet.OData.Formatter.Deserialization.ODataPrimitiveDeserializer.Read(ODataMessageReader messageReader, Type type, ODataDeserializerContext readContext)' +
  '\r\n   at Microsoft.Crm.Extensibility.ODataV4.CrmODataBinaryTypeDeserializer.Read(ODataMessageReader messageReader, Type type, ODataDeserializerContext readContext)' +
  '\r\n   at Microsoft.AspNet.OData.Formatter.ODataInputFormatterHelper.ReadFromStream(Type type, Object defaultValue, IEdmModel model, ODataVersion version, Uri baseAddress, IWebApiRequestMessage internalRequest, Func`1 getODataRequestMessage, Func`2 getEdmTypeDeserializer, Func`2 getODataPayloadDeserializer, Func`1 getODataDeserializerContext, Action`1 registerForDisposeAction, Action`1 logErrorAction).';

function bodyOf(c) {
  if (typeof c.body !== 'string') return c.body ?? {};
  try {
    return JSON.parse(c.body);
  } catch {
    throw invalid('Request body is not valid JSON.');
  }
}

// The Web API validates a file column's PATCH media type before storing any bytes. The block
// messages and internal file APIs use different payloads and never pass through this route.
function fileUploadError(c, kind) {
  if (kind !== 'file' || !c.req) return;
  const media = String(header(c, 'content-type') ?? '')
    .split(';', 1)[0]
    .trim();
  const type = media.toLowerCase();
  if (type === 'application/octet-stream') return;
  const headers = { 'Content-Type': JSON_CONTENT_TYPE };
  if (type && type !== 'application/json')
    return {
      status: 415,
      headers,
      body: {
        error: { code: '', message: `The request entity's media type '${media}' is not supported for this resource.` },
      },
    };
  headers.REQ_ID = c.requestId;
  if (typeof c.body?.value === 'string')
    return {
      status: 500,
      headers: { ...headers, 'X-Content-Type-Options': 'nosniff' },
      body: { error: { code: '0x0', message: 'Object reference not set to an instance of an object.' } },
    };
  let reason = 'Microsoft.OData.ODataException: An unexpected property was found in the payload.';
  if (!type)
    reason =
      'Microsoft.OData.ODataContentTypeException: A missing or empty content type header was found when trying to read a message. The content type header is required.' +
      BINARY_READ_STACK;
  else if (Object.keys(c.body ?? {}).some((key) => key.endsWith('@odata.bind')))
    reason =
      "Microsoft.OData.ODataException: An OData property annotation 'odata.bind' was found. This property annotation is either not recognized or not expected at the current position.";
  return {
    status: 400,
    headers,
    body: {
      error: {
        code: BASE64_INNER,
        message: `Error identified in Payload provided by the user for Entity :'', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : ${reason}`,
      },
    },
  };
}

function mappingOfSet(store, set) {
  try {
    return store.resolveMapping(set);
  } catch {
    return null;
  }
}

// Releases the file currently on a column, adding its key to `released`. Caller holds the store transaction.
function release(store, mapping, row, { column, kind }, released = []) {
  if (heldFile(store, mapping, row, column)) {
    released.push(fileKey(row[column]));
    delete filesOf(store)[row[column]];
  }
  row[column] = null;
  if (kind === 'file') row[`${column}_name`] = null;
}

// The image that replaces another one keeps its id; one set on an empty column gets a new id (live open31 id.*).
function keepImageId(store, entry, replaced) {
  if (replaced) entry.imageId = filesRead(store)[replaced]?.imageId ?? replaced;
}

// Puts a new file on a row, releasing the one it replaces. Returns the new file id.
function place(store, mapping, row, { column, kind, entry, fileId }, released) {
  if (kind === 'image') keepImageId(store, entry, row[column]);
  release(store, mapping, row, { column, kind }, released);
  filesOf(store)[fileId] = entry;
  row[column] = fileId;
  // An elastic row does not keep the name (recorded 2026-12-24, two runs). A download still names the file
  // here, which is not recorded.
  if (kind === 'file') row[`${column}_name`] = isElastic(mapping) ? null : entry.name;
  return fileId;
}

/**
 * Creates one row a message builds on the caller's behalf (block-committed notes and attachments, delivered email
 * attachments, SharePoint document locations) through the records layer's internal create (dataverse-records.mjs
 * createInternal, whose JSDoc lists what differs from a Web API create): authorization, state defaults, write hooks,
 * plug-in steps, system columns and the 412 alternate-key answer. Call it inside the caller's store transaction; returns the stored row.
 */
export function createThroughPipeline(api, c, logical, data) {
  return api.records.createInternal(c, logical, data);
}

// Upload and download sessions per API (api -> continuation token -> session). install registers them; reset clears them.
const sessionsByApi = new WeakMap();
const sasInlineByApi = new WeakMap();

/**
 * The storage keys of the open upload sessions. After a refused commit the blocks of a session are in objects that no row names:
 * the sweep (dataverse-storage-routing.mjs) keeps them while the session can still commit them.
 */
export function openUploadKeys(api) {
  const keys = new Set();
  for (const { mode, key, rest } of sessionsByApi.get(api)?.values() ?? []) {
    if (mode === 'download') continue;
    for (const held of [key, rest?.key]) keys.add(held);
  }
  return keys;
}

// In-memory only: a reset ends every open upload and download session. Files already stored on rows are kept.
export function reset(api) {
  sessionsByApi.get(api)?.clear();
  sasInlineByApi.get(api)?.clear();
}

// A portal read answers the image's id, moment and download address.
function projectPortalImageParts(mapping, row, column, fileId, entry) {
  const moment = entry ? Date.parse(entry.createdOn) : null;
  Object.assign(row, {
    [`${column}id`]: fileId,
    [`${column}_timestamp`]: moment,
    [`${column}_url`]: entry
      ? `/Image/download.aspx?Entity=${mapping.logicalName}&Attribute=${column}&Id=${fileId}&Timestamp=${moment}`
      : null,
  });
}

// The Target's own columns and lookup binds make the row; the bytes and their facts come from the session.
// An attachment commit on another role's session takes its activity from the Target alone, and a Target without one is
// refused by that (live cov6-writes writes.r6-annotation-commit-unknown-block.other-role: a note session).
const ATTACHMENT_OBJECT =
  /^(?:objectid|objecttypecode|activityid|_objectid_value|_activityid_value)$|^(?:objectid|activityid)(?:_\w+)?@odata\.bind$/;
function assertAttachmentObject(logical, target) {
  if (logical !== 'activitymimeattachment' || !target || typeof target !== 'object') return;
  const type = String(target['@odata.type'] ?? '').replace(/^#?Microsoft\.Dynamics\.CRM\./, '');
  if (type !== logical || Object.keys(target).some((key) => ATTACHMENT_OBJECT.test(key))) return;
  throw invalid('The attachment cannot be saved. The ObjectTypeCode and ObjectID are missing.');
}
function fillOwnBlocksRow(row, logical, target, id, body) {
  for (const [key, value] of Object.entries(target)) if (!key.startsWith('@') && !(key in row)) row[key] = value;
  row[logical === 'annotation' ? 'annotationid' : 'activitymimeattachmentid'] = id;
  if (logical === 'annotation') Object.assign(row, { documentbody: body, isdocument: true });
  else row.body = body;
}

// The raw value of a file or an image is read with the options any $value read checks first: a repeated option name and
// $select/$expand on a binary (live open26 file.001, .014-.018, image.001, .014-.018), answered as the stream's own errors
// are, as plain JSON. Other options are ignored.
function assertValueOptions(c) {
  if (c.method !== 'GET' || c.route?.kind !== 'value' || !c.dataverseHttpReader || c.portal) return;
  assertQueryNames(c.url);
  try {
    assertSelectExpandText(c.url.searchParams, 'Edm.Binary');
  } catch (error) {
    if (error instanceof DataError)
      error.details = { ...error.details, unannotated: true, contentType: 'application/json' };
    throw error;
  }
}

// A read of a file or image names the annotations it was asked for, as every Web API read does (live q17w-s7 p.single.75, .84).
function withAnnotations(c, answer) {
  const read = c.method === 'GET' && answer?.status >= 200 && answer.status < 300;
  const applied = read && preferenceApplied({ annotations: c.prefer?.annotations });
  return applied ? { ...answer, headers: { ...answer.headers, 'Preference-Applied': applied } } : answer;
}

// The columns of the row a block commit creates, beside its file facts.
function fillBlocksRow(row, logical, session, target, body) {
  const id = session.rowId,
    regarding = { id: session.id, logical_name: session.entity };
  if (session.own) fillOwnBlocksRow(row, logical, target, id, body);
  else if (logical === 'annotation') {
    Object.assign(row, {
      annotationid: id,
      objectid: regarding,
      objecttypecode: session.entity,
      documentbody: body,
      isdocument: true,
    });
    if (target.subject != null) row.subject = target.subject;
  } else {
    Object.assign(row, {
      activitymimeattachmentid: id,
      objectid: regarding,
      objecttypecode: session.entity,
      activityid: regarding,
      body,
    });
  }
}

// A range chunk goes to the session its start opened for the same row and column.
function assertRangeSession(session, mapping, column, id) {
  if (
    session.mode !== 'range' ||
    session.entity !== mapping.logicalName ||
    session.column !== column ||
    !sameGuid(session.id, id)
  ) {
    throw invalid('The file upload session is not valid.');
  }
}
// Every chunk but the last one has the announced size. A refused chunk is not stored and leaves the upload open; the
// last one completes the file with the chunks stored until then, wherever it starts.
function assertChunkRange(match, bytes, { start, end, last }) {
  if (!match || bytes.length !== end - start + 1 || (!last && bytes.length !== CHUNK_SIZE))
    throw new DataError(
      `Content range is either not valid or size of the payload [${bytes.length}] doesn't match with the chunk size provided.`,
      416,
      'InvalidRequest',
      { httpStatus: 416, innerCode: '0x80090005', repeatRequestId: true },
    );
}
export function install(api) {
  const { store, change, principals, recordHooks, registry } = api;
  // Upload and download sessions keyed by continuation token.
  const sessions = new Map();
  sessionsByStore.set(store, sessions);
  const sasInline = new Map();
  sasInlineByApi.set(api, sasInline);
  const sasSecret = randomBytes(32);
  const clock = () => api.clock?.() ?? (api.store?.clock ?? systemClock).now();
  const uuid = () => (api.ids ?? api.store?.ids ?? systemIds).uuid();
  // File and image ids are sequential, as newsequentialid() makes them: one tail per run and a first group that counts up in
  // SQL Server's uniqueidentifier order, so ordering by the column follows the uploads (live q17w-s7 s.media.orderby.3.file,
  // p.mediafetch.0). The count starts at the clock's second, so a restarted simulator keeps counting up.
  const sequence = { tail: null, last: 0 };
  const fileUuid = () => {
    sequence.tail ??= uuid().slice(8);
    sequence.last = Math.max(sequence.last + 1, Math.floor(clock() / 1000)) % 2 ** 32;
    // The first group is compared from its last byte to its first: the count's high byte is written last.
    return sequence.last.toString(16).padStart(8, '0').match(/../g).reverse().join('') + sequence.tail;
  };
  const sasSignature = (key, expiry, permission) =>
    createHmac('sha256', sasSecret).update(`${key}\n${expiry}\n${permission}`).digest('base64url');
  const sasUrl = (c, key, permission) => {
    const expiry = new Date(clock() + 3600_000).toISOString(); // NOSONAR: no behaviour-preserving alternative
    return `${c.origin}/_sas/files/${encodeURIComponent(key)}?${new URLSearchParams({ se: expiry, sp: permission, sig: sasSignature(key, expiry, permission) })}`;
  };
  sessionsByApi.set(api, sessions);
  // Upload and download sessions have no idle expiry: a chunked, a block upload, an opened but empty and a download session
  // were all used after 16 idle minutes (live cov3-writes-idle writes.chunk-session-idle-expiry, cov5-writes-idle
  // writes.r5-blocks-session-idle.*); the session cap and the byte budget bound them. Signed copies expire.
  const purge = () => {
    for (const [key, entry] of sasInline) if (entry.expiresAt <= clock()) sasInline.delete(key);
  };
  // Memory bounds (simulator settings maxUploadSessions and maxUploadBytes): open upload sessions, and bytes held in memory by
  // upload sessions plus inline note/attachment SAS copies. Native limits and wording are not known; refusals use the module's
  // 400 InvalidRequest, as its other size limits do.
  const maxSessions = () => api.settings?.maxUploadSessions ?? MAX_UPLOAD_SESSIONS;
  const maxBuffered = () => api.settings?.maxUploadBytes ?? MAX_UPLOAD_BYTES;
  const heldBy = (session) => {
    if (session.mode === 'range') return session.received;
    if (session.mode === 'blocks') return session.bytes;
    return 0;
  };
  const buffered = () => {
    let total = 0;
    for (const session of sessions.values()) total += heldBy(session);
    for (const entry of sasInline.values()) total += String(entry.data).length;
    return total;
  };
  // Refuses growing one session (or a new SAS copy, session null) to `size` bytes past the byte budget.
  // The least recently used range (or download) session other than the one in use gives way to a new one at the simulator's
  // bounds; a block upload session is not released, a new one is refused at the cap. Answers whether one was released.
  const releaseOldest = (keep, mode = 'range') => {
    const stale = [...sessions.entries()]
      .filter(([, s]) => s.mode === mode && s !== keep)
      .sort(([, a], [, b]) => a.touchedAt - b.touchedAt)[0];
    if (stale) sessions.delete(stale[0]);
    return Boolean(stale);
  };
  const reserve = (session, size) => {
    const over = () => buffered() - (session ? heldBy(session) : 0) + size > maxBuffered();
    let released = true;
    while (released && over()) released = releaseOldest(session);
    if (over()) {
      throw invalid(
        `The simulator buffers at most ${maxBuffered()} bytes of in-flight uploads (dataverse.maxUploadBytes).`,
      );
    }
  };
  const openSession = (token, session) => {
    purge();
    const download = session.mode === 'download';
    const open = () => [...sessions.values()].filter((s) => (s.mode === 'download') === download).length;
    if (open() >= maxSessions()) releaseOldest(null, download ? 'download' : 'range');
    if (!download && open() >= maxSessions()) {
      throw invalid(
        `The simulator allows at most ${maxSessions()} open upload sessions (dataverse.maxUploadSessions).`,
      );
    }
    sessions.set(token, { ...session, touchedAt: clock() });
  };
  // A read refreshes the order used to evict range and download sessions at capacity.
  const liveSession = (token) => {
    purge();
    const session = sessions.get(token);
    if (session) session.touchedAt = clock();
    return session;
  };
  // Ends what a session has received, by `end`. A change set that is taken back, as one that starts again after a wait for a
  // row (data.mjs startAgainAfterWait), finds the session as it was before its first commit.
  const endUpload = (token, session, end) => {
    const { key, rest } = session;
    const dropRest = () => rest && storage()?.released([rest.key]);
    const inTransaction = store.inTransaction();
    if (inTransaction && !session.before) {
      const before = { ...session };
      session.before = before;
      // The sweep keeps what an open session names (openUploadKeys), and this one names it again after a rollback.
      const unhold = [key, rest?.key].filter(Boolean).map((held) => hold(held));
      const settle = () => {
        session.before = null;
        for (const release of unhold) release();
      };
      store.onRollback(() => {
        sessions.set(token, Object.assign(session, before));
        settle();
      });
      store.onCommit(settle);
    }
    session.rest = null;
    end();
    if (inTransaction) store.onCommit(dropRest);
    else dropRest();
  };
  // Note and attachment sessions follow the organization attachment rule (Base64 length); file and image columns follow MaxSizeInKB.
  const assertSessionSize = (session, size) =>
    session.role
      ? assertAttachmentSize(store.state, 4 * Math.ceil(size / 3))
      : assertSize(session.kind, maxBytes(session.kind, session.def), size);
  const write = (fn) => change(() => store.transact(fn));
  const storage = () => storageByApi.get(api) ?? null;
  // Per key: one route may be served while the other is not (a declared provider that is missing keeps its bytes in state).
  const routed = (key) => Boolean(key.startsWith('annotations/') ? storage()?.annotations : storage()?.files);
  // In-flight keys, which the routing sweep and release flush skip: held from before a put until the owning write settles.
  const hold = (key) => storage()?.hold?.(key) ?? (() => {});
  const providerOf = (key) => {
    const provider = key.startsWith('annotations/') ? storage()?.annotations : storage()?.files;
    if (!provider)
      throw new DataError(
        'The file bytes are held by a storage provider this runtime does not have.',
        503,
        'StorageUnavailable',
      );
    return provider;
  };
  // A failed provider write answers the storage failure, and the routing module records its STORAGE_WRITE_FAILED diagnostic.
  const failedWrite = (logical, id, key) => storage()?.failed?.(logical, id, key) ?? storageWriteFailed();
  // Rollback safety: bytes reach the provider before the row transaction; a write hands the keys it released to the routing
  // module after it settles, which deletes those no committed row references. Bytes a failed write stored are swept as orphans.
  // A caller inside a transaction (`joins`) is already in the queue of changes: its files join that transaction.
  const writeFiles = async (fn, { joins = false } = {}) => {
    const released = [];
    const work = () => fn(released);
    try {
      return await (joins ? store.joinTransaction(() => store.transact(work)) : write(work));
    } finally {
      const settle = () => released.length && storage()?.released(released);
      if (joins) store.onCommit(settle);
      else settle();
    }
  };
  // The Update message of a file or image route: `row` holds the columns it stores, `target` what the steps see of them.
  const updateFile = (c, mapping, id, fileChange, options = {}) =>
    api.records.updateInternal(
      c,
      mapping.logicalName,
      id,
      {},
      { authorized: true, writeOptions: { fileChange, ...(c.portal ? { portalRequest: true } : {}), ...options } },
    );
  // The requests whose messages were recorded (2026-12-24, two runs): the Web API's PUT and DELETE of an image column,
  // whether or not it keeps the full image, and the PUT, PATCH and DELETE of a file column, each as one request. Taken
  // from these and not recorded: a PATCH with the bytes of an image, a column that is not the primary image, and an empty
  // PUT of a column that keeps the thumbnail only. Not recorded either, and without a message: a chunked image, a file
  // sent in ranges, DeleteFile, an elastic row, the flow connector, the file calls of a handler, and the portal but for
  // its PUT and DELETE (sendsFileUpdates, webapi-handler.mjs), recorded for a file and for an image column that keeps the
  // thumbnail only, and taken from these for one that keeps the full image.
  const sendsUpdates = (c, mapping) =>
    ((Boolean(c.dataverseHttpReader) && !c.portal) || Boolean(c.sendsFileUpdates)) && !isElastic(mapping);
  // These Updates of a file column have no PreValidation, so a step registered there cannot refuse the file (recorded
  // 2026-12-24, two runs). It is named once.
  const unreachedSteps = new Set();
  const reportUnreachedSteps = (mapping, column) => {
    const { steps, diagnostic } = store.pluginPipeline ?? {};
    const listed = typeof steps === 'function' ? steps() : [];
    for (const { id: stepId, enabled, stage, message, entity, filteringAttributes = [] } of listed) {
      if (!enabled || stage !== 10 || unreachedSteps.has(stepId)) continue;
      if (String(message).toLowerCase() !== 'update' || entity !== mapping.logicalName) continue;
      if (!filteringAttributes.includes(column)) continue;
      unreachedSteps.add(stepId);
      diagnostic?.({
        code: 'PLUGIN_STEP_FILE_COLUMN_NOT_RUN',
        severity: 'warning',
        stepId,
        entity,
        column,
        message: `The PreValidation step on Update of ${entity} is filtered on the file column ${column}. A request to that column runs no PreValidation step, so this step cannot refuse a file. Register it at PreOperation.`,
      });
    }
  };
  const updateFileColumn = (c, mapping, id, { column, change }) => {
    reportUnreachedSteps(mapping, column);
    return updateFile(c, mapping, id, change, { skipPreValidation: true });
  };
  const noFile = (column) => ({ row: { [column]: null, [`${column}_name`]: null }, target: { [column]: null } });
  const newFile = (column, fileId, name) => ({
    row: { [column]: fileId, [`${column}_name`]: name },
    target: { [column]: fileId },
  });
  // A file over another one sends two Updates in one transaction: the column without a file, then with the new one. The
  // first one was refused in the recording; that a refusal of the second one restores the file too is assumed.
  const uploadFile = (c, mapping, { id, column, entry, fileId }) =>
    writeFiles(
      () =>
        underPlatformMessage(store, 'CommitFileBlocksUpload', async () => {
          if (recordOf(store, mapping, id)[column] != null)
            await updateFileColumn(c, mapping, id, { column, change: noFile(column) });
          filesOf(store)[fileId] = entry;
          await updateFileColumn(c, mapping, id, { column, change: newFile(column, fileId, entry.name) });
        }),
      c,
    );
  // Puts a file on its row. `messages` marks a request whose Update was recorded: an image on an empty column shows only
  // <column>id in the Target, and one over another image sends no message and leaves the row version and modifiedon.
  // Every other route takes a new row version and modifiedon.
  const placeOn = (c, mapping, { id, column, kind, entry, fileId, messages = false }) =>
    writeFiles(async (released) => {
      // The row is edited where it is, so a change of it during the wait would be a conflict.
      await store.claimRows([[mapping.logicalName, id]], { readsAgain: true });
      const row = recordOf(store, mapping, id);
      if (messages && (kind === 'file' || row[column] == null)) {
        filesOf(store)[fileId] = entry;
        const change =
          kind === 'file'
            ? newFile(column, fileId, entry.name)
            : { row: { [column]: fileId }, target: { [`${column}id`]: fileId } };
        return updateFile(c, mapping, id, change);
      }
      place(store, mapping, row, { column, kind, entry, fileId }, released);
      if (!messages) api.records.touchInternal(c, mapping.logicalName, row);
    }, c);
  // A new image has the parent message of a file (recorded for the portal's PUT on 2026-12-24, two runs).
  const sendContent = (c, mapping, content) =>
    content.kind === 'file'
      ? uploadFile(c, mapping, content)
      : underPlatformMessage(store, 'CommitFileBlocksUpload', () =>
          placeOn(c, mapping, { ...content, messages: true }),
        );
  // Removing an image shows `value` in the Target, and <column>id when there was one.
  const imageRemoval = (mapping, id, column, value) => ({
    row: { [column]: null },
    target: { [column]: value, ...(recordOf(store, mapping, id)[column] == null ? {} : { [`${column}id`]: null }) },
  });
  // Stores a prepared entry's bytes: provider put under files/<fileId>, or base64 on the entry.
  const keep = async (entry, fileId, bytes) => {
    if (!routed(fileKey(fileId))) entry.data = bytes.toString('base64');
    else {
      entry.key = fileKey(fileId);
      await awaitStored(
        () => storage().files.put(entry.key, bytes, { contentType: entry.mimeType }),
        () => failedWrite(entry.entity, entry.recordId, entry.key),
      );
    }
    return entry;
  };
  const sizeOf = (block) => (typeof block === 'number' ? block : (block?.length ?? 0));
  // A routed upload session stages its blocks in the provider under the key its bytes will have; in memory otherwise.
  // The memory caps above still count a routed session's bytes, so open sessions bound the provider's staging area too.
  // ponytail: blocks of a session that expires or is reset stay in the provider's staging area, and the joined bytes of a
  // refused commit under their own key, which no row names; clear staging by age in
  // the provider if abandoned uploads pile up.
  const stagePart = (session, blockId, body) =>
    awaitStored(
      () => providerOf(session.key).put(session.key, body, { blockId }),
      () => failedWrite(session.entity ?? null, session.id ?? null, session.key),
    );
  // Stages blocks again from the object `key`, which holds their bytes in this order.
  const stageFrom = async (session, key, blocks) => {
    let start = 0;
    for (const [blockId, length] of blocks) {
      const range = { start, end: start + length - 1 };
      start += length;
      const bytes = length ? await readStoredBytes(api, { key }, range) : Buffer.alloc(0);
      await stagePart(session, blockId, bytes);
    }
  };
  // A refused commit leaves a session its blocks. The provider has used them up, so each is staged again: the listed ones from
  // the joined bytes, the others from the object that setAside made.
  const stageAgain = async (session) => {
    const { joined, rest } = session;
    if (joined) await stageFrom(session, session.key, joined.blocks);
    if (rest) await stageFrom(session, rest.key, rest.blocks);
    forgetJoined(session);
  };
  const forgetJoined = (session) => {
    const { rest } = session;
    Object.assign(session, { joined: null, rest: null });
    if (rest) storage()?.released([rest.key]);
  };
  const commitStaged = (session, blocks, options) =>
    awaitStored(
      () =>
        providerOf(session.key).commit(
          session.key,
          blocks.map(([blockId]) => blockId),
          options,
        ),
      () => failedWrite(session.entity ?? null, session.id ?? null, session.key),
    );
  // A provider's commit drops the staged blocks that its list does not name, and a refused commit must leave them too. Only a
  // commit makes staged bytes readable, so all blocks are committed once, the others copied to an object of their own, and
  // the listed ones staged again for the commit that the client asked for.
  const setAside = async (session, listed, others) => {
    const sizeOfAll = (blocks) => blocks.reduce((total, [, length]) => total + length, 0);
    const blocks = [...listed, ...others];
    await commitStaged(session, blocks);
    session.joined = { blocks };
    const key = `${session.key}-rest`;
    const provider = providerOf(key);
    const start = sizeOfAll(listed);
    const length = sizeOfAll(others);
    const copy = async () => {
      if (!length) return provider.put(key, Buffer.alloc(0));
      const { body } = await provider.get(session.key, { range: { start, end: start + length - 1 } });
      try {
        return await provider.put(key, body);
      } finally {
        releaseBody(body);
      }
    };
    const unhold = hold(key);
    try {
      await awaitStored(copy, () => failedWrite(session.entity ?? null, session.id ?? null, key));
      session.rest = { key, blocks: others };
    } finally {
      unhold();
    }
    session.joined = { blocks: listed };
    await stageFrom(session, session.key, listed);
  };
  const stageBlock = async (session, blockId, body) => {
    if (!routed(session.key)) return session.blocks.set(blockId, body);
    await stageAgain(session);
    await stagePart(session, blockId, body);
    session.blocks.set(blockId, body.length);
  };
  // Waits until no other transaction holds the row that the joined bytes go to, before the provider commits them.
  const rowIsFree = (mapping, id) => {
    const claim = () => store.claimRows([[mapping.logicalName, id]]);
    return store.inTransaction() ? claim() : store.tryPluginCallback(claim, { read: true });
  };
  // Joins the listed blocks: committed by the provider (never joined in memory) or concatenated. Returns { size, head, bytes? }.
  // A provider uses the blocks up when it commits them, so the session keeps the result for a message that starts again
  // after a wait (data.mjs startAgainAfterWait).
  const joinBlocks = async (session, list, contentType) => {
    if (!routed(session.key)) {
      const bytes = Buffer.concat(list.map((blockId) => session.blocks.get(String(blockId))));
      return { size: bytes.length, head: bytes, bytes };
    }
    const asked = JSON.stringify([list, contentType]);
    const provider = providerOf(session.key);
    // Something other than Mirage can have deleted the object from the provider.
    if (session.joined?.asked === asked && (await provider.head(session.key))) return session.joined;
    await stageAgain(session);
    const named = new Set(list.map(String));
    const blocks = list.map((blockId) => [String(blockId), session.blocks.get(String(blockId))]);
    const others = [...session.blocks].filter(([blockId]) => !named.has(blockId));
    if (others.length) await setAside(session, blocks, others);
    const { size } = await commitStaged(session, blocks, { contentType });
    const head = size
      ? await readStoredBytes(api, { key: session.key }, { start: 0, end: Math.min(size, 16) - 1 })
      : Buffer.alloc(0);
    session.joined = { asked, size, head, blocks };
    return session.joined;
  };
  // c.authorized: the caller checked its own explicit grants (fileContentInternal); no role check then.
  const authorize = (c, mapping, operation, row) =>
    c.authorized === true
      ? undefined
      : principals.authorize({ user: c.user, entity: mapping.logicalName, operation, row, mapping });
  // Column security: a secured file or image column needs the field permission a column read or write needs. api.fieldSecurity
  // comes from the FLS extension, installed after this module, so it is read per call. A refusal is fls denied(), the same 403
  // a column gets. c.authorized (fileContentInternal) checked its own grants.
  const authorizeColumn = (c, mapping, column, operation, recordId) => {
    const fls = api.fieldSecurity;
    if (c.authorized === true || !fls || !column) return;
    const allowed =
      operation === 'read'
        ? fls.canRead(c.user, mapping.logicalName, column, recordId)
        : fls.canWrite(c.user, mapping.logicalName, column, operation, recordId);
    if (!allowed) throw fieldDenied(operation, c.user, column, mapping.logicalName);
  };
  // A block session names the row and column it reads or writes. Every use checks the caller's field permission again.
  const authorizeSession = (c, session, operation) => {
    if (session.entity && session.column)
      authorizeColumn(c, store.resolveMapping(session.entity), session.column, operation, session.id);
  };
  const sessionOf = (token, mode) => {
    const session = liveSession(String(token ?? ''));
    // A text the service never issued does not read as a token (live cov2-writes writes.blocks-upload-bad-token).
    if (!session && !guidKey(String(token ?? ''))) throw invalid(BAD_TOKEN, UNDECRYPTED_INNER);
    if (session?.mode !== mode) throw invalid('The file continuation token is not valid.');
    return session;
  };
  // A name with a quote is refused, by the single and chunked upload (live cov5-cross
  // cross.file-download-name-with-punctuation.upload) and by the block upload (cov7-cross
  // cross.file-name-separators-without-quote.blocks-quote.init); parentheses, a comma, a semicolon, an apostrophe, a percent
  // sign, '=' and '&' are stored on every route (cov7-cross cross.file-name-separators-without-quote.*).
  const refuseQuotedName = (c, name) => {
    if (c.dataverseHttpReader && !c.portal && name?.includes('"')) throw invalid(UNEXPECTED, UNDECRYPTED_INNER);
  };
  const namedFile = (c) => {
    const sent = header(c, 'x-ms-file-name');
    const name = sent != null ? sentHeaderName(c, sent) : c.url.searchParams.get('x-ms-file-name');
    refuseQuotedName(c, name);
    return name;
  };
  const fileName = (c) => {
    const name = namedFile(c);
    if (!name) throw invalid('x-ms-file-name is required.');
    return name;
  };
  const reply = (c, name, fields) => ({
    status: 200,
    body: { '@odata.context': contextUrl(c.origin, c.version, `${CRM}${name}Response`), ...fields },
  });

  // A PUT of a body that is no JSON uploads the column's file as a PATCH does (live cov2-writes writes.put-file-octet-stream
  // and writes.put-image-octet-stream); a JSON one sets the property.
  const sendsBytes = (c) => {
    const type = String(header(c, 'content-type') ?? '').trim();
    return type !== '' && !/^application\/json\b/i.test(type);
  };
  // A direct write of an image column without a byte removes the image as null does, whatever its content type (recorded
  // 2026-12-24, two runs). The start and the chunks of a chunked upload carry their own bodies.
  const emptyImageWrite = (c, kind) =>
    kind === 'image' &&
    Boolean(c.dataverseHttpReader) &&
    !c.portal &&
    c.emptyBody === true &&
    header(c, 'x-ms-transfer-mode') == null &&
    !c.url.searchParams.has('sessiontoken');
  // A direct upload to a file column without a byte.
  const emptyFileUpload = (c, kind) =>
    kind === 'file' && Boolean(c.dataverseHttpReader) && !c.portal && !c.bodyBuffer?.length;
  // A row named by an alternate key takes the same requests; the records layer answers for one it does not find.
  const streamRowId = (mapping, key, named) =>
    named?.id ?? (named && store.findByKey(mapping, key, { readOnly: true })?.[mapping.idColumn]);

  async function stream(c) {
    const route = c.route;
    if (route?.kind !== 'property' && route?.kind !== 'value') return undefined;
    const mapping = mappingOfSet(store, route.set);
    const found = mapping && fileColumn(mapping, route.segment);
    const named = found ? parseKey(route.key) : undefined;
    const id = streamRowId(mapping, route.key, named);
    const direct = c.dataverseHttpReader && !c.portal;
    if (direct && named?.alternate && !id && c.method === 'PATCH' && route.kind === 'property')
      throw missingKeyError(mapping, named.alternate);
    if (!found || !id) return undefined;
    return streamAnswer(c, { route, direct, mapping, id, found });
  }
  // The records layer writes the null: a PUT without a body clears the property there.
  function emptyImage(c, mapping, id, column) {
    if (c.fileChange) return undefined;
    const fileChange = sendsUpdates(c, mapping) ? imageRemoval(mapping, id, column, NO_BYTES) : { row: {}, target: {} };
    return api.records.handle({ ...c, method: 'PUT', fileChange });
  }
  // The answer of a stream route to the file or image column of a row that exists.
  function streamAnswer(c, { route, direct, mapping, id, found }) {
    if (route.kind === 'property' && c.method === 'GET' && found.kind === 'file' && direct)
      return fileProperty(c, { mapping, id, ...found });
    if (route.kind === 'value' && direct && found.kind === 'file' && (c.method === 'PATCH' || c.method === 'DELETE'))
      throw valueWriteError();
    if (route.kind === 'value') return c.method === 'GET' ? download(c, { mapping, id, ...found }) : undefined;
    if (direct && (c.method === 'PUT' || c.method === 'PATCH') && emptyImageWrite(c, found.kind))
      return emptyImage(c, mapping, id, found.column);
    if (c.method === 'PATCH' || (c.method === 'PUT' && direct && (sendsBytes(c) || emptyFileUpload(c, found.kind))))
      return upload(c, { mapping, id, ...found });
    if (c.method === 'DELETE') return clear(c, { mapping, id, ...found });
    return undefined;
  }

  // A file column read as a property answers its content as text, with the headers of its raw value (live open41
  // *.file.property); the records layer answers for an empty one.
  async function fileProperty(c, target) {
    const { mapping, id, column } = target;
    if (!heldFile(store, mapping, recordOf(store, mapping, id), column)) return undefined;
    const { headers: given, body } = await download(c, target, { whole: true });
    const headers = { ...given };
    delete headers['OData-Version'];
    return {
      status: 200,
      headers,
      body: {
        '@odata.context': contextUrl(
          c.origin,
          c.version,
          `${mapping.entitySet}(${canonicalKey(mapping, c.route.key)})/${column}`,
        ),
        value: Buffer.from(body).toString('base64'),
      },
    };
  }

  // The name an upload stores.
  function uploadName(c, chunked) {
    // A direct single upload without a name stores Untitled.txt (live cov-writes writes.file-upload-no-name).
    const native = c.dataverseHttpReader && !c.portal;
    if (!native) return fileName(c);
    // A chunked start may leave the name to its chunks (live cov7-writes writes.r7-chunked-start-without-name).
    return namedFile(c) || (chunked ? null : UNNAMED);
  }
  // A chunked upload's start opens its session and answers where its chunks go.
  function startChunkedUpload(c, { mapping, id, column, kind, def, name }) {
    // A chunked start with a name the organization blocks opens no session (live cov7-writes
    // writes.r7-chunked-blocked-extension.start, .header.start: the name in the query or the header).
    if (kind === 'file' && name) assertExtensionAllowed(store.state, name);
    const continuation = uuid();
    const fileId = fileUuid();
    openSession(continuation, {
      mode: 'range',
      entity: mapping.logicalName,
      id,
      column,
      kind,
      def,
      name,
      received: 0,
      chunks: new Map(),
      fileId,
      key: fileKey(fileId),
    });
    // The request's own options come first (live gaps file.chunked-patch-upload).
    const sent = c.url.search.slice(1);
    const location = `${c.origin}/api/data/${c.version}/${c.route.set}(${c.route.key})/${column}?${sent ? sent + '&' : ''}sessiontoken=${continuation}`;
    return {
      status: 200,
      chunkedUpload: true,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Accept-Ranges': 'bytes',
        Location: location,
        'x-ms-chunk-size': String(CHUNK_SIZE),
        'Access-Control-Expose-Headers': 'x-ms-chunk-size',
      },
    };
  }
  /** Whether the image column of the row already holds these bytes. */
  async function holdsImage(mapping, id, column, bytes) {
    const held = filesRead(store)[recordOf(store, mapping, id)[column]];
    return Boolean(held) && bytes.equals(Buffer.from(await readStoredBytes(api, held)));
  }
  async function upload(c, { mapping, id, column, kind, def }) {
    authorize(c, mapping, 'update', recordOf(store, mapping, id));
    authorizeColumn(c, mapping, column, 'update', id);
    if (c.dataverseHttpReader && !c.portal) assertUploadOptions(c, kind);
    const token = c.url.searchParams.get('sessiontoken');
    if (token) return chunk(c, { mapping, id, column, kind, def, token });
    const chunked = String(header(c, 'x-ms-transfer-mode') ?? '').toLowerCase() === 'chunked';
    const name = uploadName(c, chunked);
    if (chunked) return startChunkedUpload(c, { mapping, id, column, kind, def, name });
    // The empty body of a PUT counts before its content type.
    const empty = emptyFileUpload(c, kind);
    const error = empty && c.method === 'PUT' ? null : fileUploadError(c, kind);
    if (error) return error;
    // A file column takes no name the organization blocks (live cov6-writes writes.r6-file-column-blocked-extension: .exe).
    if (kind === 'file') assertExtensionAllowed(store.state, name);
    // An upload without a byte is refused, and the row keeps its file (recorded 2026-12-24, two runs).
    if (empty) throw invalid('Validate the request.', '0x80060888');
    const bytes = Buffer.from(c.bodyBuffer ?? []),
      fileId = fileUuid();
    if (kind === 'image' && c.dataverseHttpReader && !c.portal && (await holdsImage(mapping, id, column, bytes))) {
      await write(() => restampImage(recordOf(store, mapping, id), column));
      return { status: 204 };
    }
    const unhold = hold(fileKey(fileId));
    try {
      const entry = await keep(
        prepared({
          logical: mapping.logicalName,
          id,
          column,
          kind,
          def,
          name,
          size: bytes.length,
          head: bytes,
          mimeType: mimeOf(c),
          now: clock(),
        }),
        fileId,
        bytes,
      );
      if (sendsUpdates(c, mapping)) await sendContent(c, mapping, { id, column, kind, entry, fileId });
      else await placeOn(c, mapping, { id, column, kind, entry, fileId });
    } finally {
      unhold();
    }
    return { status: 204 };
  }

  // `asked` names a last chunk. The provider has used the blocks up when it starts again after a wait for its row, so the
  // session then keeps the joined bytes (joinBlocks).
  const stageChunk = async (session, block, bytes, asked) => {
    if (!routed(session.key)) return;
    if (asked && session.joined?.asked === asked && (await providerOf(session.key).head(session.key))) return;
    await stageAgain(session);
    await stagePart(session, block, bytes);
  };
  const joinChunks = async (session, mapping, id, { asked, parts, contentType }) => {
    if (session.joined) return;
    await rowIsFree(mapping, id);
    const names = parts.map(({ part }) => part);
    await awaitStored(
      () => providerOf(session.key).commit(session.key, names, { contentType }),
      () => failedWrite(mapping.logicalName, id, session.key),
    );
    session.joined = { asked, blocks: parts.map(({ part, length }) => [part, length]) };
  };

  async function chunk(c, { mapping, id, column, kind, def, token }) {
    const session = liveSession(token);
    // A token the service never issued does not decrypt (live cov-writes writes.chunk-bad-session-token).
    if (!session)
      throw invalid(`Unable to decrypt FileContinuationToken. Encrypted token is: ${token}`, UNDECRYPTED_INNER);
    // A block upload's token on a range chunk is answered 204 and stores nothing, on its own row or another (live cov2-writes
    // writes.chunk-token-other-row and its .other-column and .same-row steps).
    if (session.mode === 'blocks') return { status: 204 };
    assertRangeSession(session, mapping, column, id);
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(header(c, 'content-range') ?? '').trim());
    const [start, end, total] = match?.slice(1).map(Number) ?? [];
    const bytes = Buffer.from(c.bodyBuffer ?? []);
    const last = end + 1 === total;
    assertChunkRange(match, bytes, { start, end, last });
    // A chunk is a block named by where it starts: one sent again replaces it (live cov8-writes
    // writes.r8-chunked-upload-multi-chunk-206.repeated read back the second one's bytes).
    const held = session.chunks.get(start);
    const received = session.received - (held?.length ?? 0) + bytes.length;
    if (last) assertCommittable(kind, def, session.chunks.size + (held ? 0 : 1), total, received);
    if (!session.fileId) {
      session.fileId = fileUuid();
      session.key = fileKey(session.fileId);
    }
    // A chunk that names the file renames it, unchecked (live cov7-writes writes.r7-chunked-blocked-extension.renamed stored
    // an .exe name sent on the chunk of a .txt start).
    const renamed = namedFile(c);
    if (renamed) session.name = renamed;
    if (last && !session.name) throw invalid('x-ms-file-name is required.');
    const block = `r${start}`;
    reserve(session, received);
    const asked = last ? JSON.stringify([start, mimeOf(c), createHash('sha256').update(bytes).digest('hex')]) : null;
    await stageChunk(session, block, bytes, asked);
    session.chunks.set(start, {
      part: routed(session.key) ? block : bytes,
      length: bytes.length,
      head: bytes.subarray(0, 16),
    });
    session.received = received;
    // A chunk short of the last one answers 206 with no body, typed as the 204 that completes the file is (live cov8-writes
    // writes.r8-chunked-upload-multi-chunk-206).
    if (!last) return { status: 206, headers: { 'OData-Version': '4.0', 'Content-Type': 'text/html; charset=utf-8' } };
    // The last chunk commits the blocks held, in the order they start. The session stays open with none: a last chunk sent
    // again alone completes a file that one chunk holds (live cov-writes writes.chunk-after-complete).
    const parts = [...session.chunks].sort(([a], [b]) => a - b).map(([, part]) => part);
    const data = routed(session.key) ? null : Buffer.concat(parts.map(({ part }) => part));
    const entry = prepared({
      logical: mapping.logicalName,
      id,
      column,
      kind,
      def,
      name: session.name,
      size: session.received,
      head: parts[0]?.head ?? Buffer.alloc(0),
      mimeType: mimeOf(c),
      now: clock(),
    });
    const unhold = hold(session.key);
    try {
      if (data) entry.data = data.toString('base64');
      else {
        entry.key = session.key;
        await joinChunks(session, mapping, id, { asked, parts, contentType: entry.mimeType });
      }
      await placeOn(c, mapping, { id, column, kind, entry, fileId: session.fileId });
    } finally {
      unhold();
    }
    endUpload(token, session, () => restartSession(session));
    return { status: 204, headers: { 'OData-Version': '4.0' } };
  }

  /* NOSONAR: retain original await boundaries for concurrent operations */ async function download(
    c,
    { mapping, id, column, kind, def },
    { whole: unranged = false } = {},
  ) {
    // Native answers the download route's own errors (404 and 416 observed) as plain application/json, not the OData minimal type,
    // a missing row too (live open27 raw.006, raw.032).
    const plain = (error) => Object.assign(error, { details: { ...error.details, contentType: 'application/json' } });
    let row;
    try {
      row = recordOf(store, mapping, id);
    } catch (error) {
      // The full image of a row that does not exist is empty (live cov4-writes-defs
      // writes.r4-image-json-over-size-primary-vs-full-image.create.full, r4-image-json-primary-far-over-limit.create.full).
      if (error instanceof DataError && error.status === 404 && kind === 'image' && fullImageAsked(c))
        return { status: 204 };
      throw error instanceof DataError && error.status === 404 ? plain(error) : error;
    }
    authorize(c, mapping, 'read', row);
    authorizeColumn(c, mapping, column, 'read', id);
    const entry = heldFile(store, mapping, row, column);
    // A file column answers an empty value with 404 (native); an image column answers 204.
    if (!entry) {
      if (kind === 'file') throw plain(missing(`No file attachment found for attribute: ${column} EntityId: ${id}.`));
      return { status: 204 };
    }
    // canStoreFullImage defaults to false, as the metadata does, so size=full answers 204 unless the column stores full images.
    if (kind === 'image' && fullImageAsked(c) && def?.canStoreFullImage !== true && entry.full !== true)
      return { status: 204 };

    // The bare portal image route, the record projection and the organization $value route use the same thumbnail bytes
    // (hosted session F2 thumbs runs a and b: the Dataverse $value read answered the portal's thumbnail); the internal
    // file seam reads the stored bytes unless it asks for the portal image.
    const thumbnail = kind === 'image' && c.url.searchParams.get('size') !== 'full';
    const shrinks = c.portalImage || c.route?.kind === 'value';
    const preview = shrinks && thumbnail ? thumbnailOf(entry.mimeType, await readStoredBytes(api, entry)) : null;
    // A thumbnail read ignores Range and answers the whole thumbnail (hosted session F1 files runs a and b, live open41
    // *.image.range).
    const range = unranged || (shrinks && thumbnail) ? undefined : header(c, 'range');
    const whole = preview ?? (range === undefined && entry.data != null ? await readStoredBytes(api, entry) : null);
    const size = whole?.length ?? storedSize(entry);
    // The type of the bytes served: a thumbnail keeps its source format (hosted session F2), so it is the stored type,
    // read from the re-encoded bytes when there are any.
    const servedType = preview ? (sniffImage(preview) ?? entry.mimeType) : entry.mimeType;
    const fullImage = kind === 'image' && !thumbnail;
    const geometry =
      fullImage && size >= PNG_HEADER_BYTES
        ? imageGeometry(whole ?? (await readStoredBytes(api, entry, { start: 0, end: PNG_HEADER_BYTES - 1 })))
        : {};
    const base = {
      'x-ms-file-size': String(size),
      'x-ms-file-name': fileColumnNameHeader(entry.name),
      mimetype: servedType,
      'Content-Disposition': fileColumnDisposition('inline', entry.name),
      'Access-Control-Expose-Headers': fullImage ? EXPOSE_FULL : EXPOSE,
      ...geometry,
    };
    // An image without size=full answers the thumbnail with no file headers at all, and with OData-Version; a whole file or
    // full-size image has none (live cov2-writes-defs writes.tmpimage-full-download). A whole file of STREAMED_FROM bytes or
    // more is sent without its length.
    if (range === undefined)
      return {
        status: 200,
        ...(kind === 'file' && size >= STREAMED_FROM ? { streamed: true } : {}),
        headers: thumbnail ? {} : { ...base, 'OData-Version': undefined },
        body: whole ?? (await readStoredBytes(api, entry)),
        contentType: servedType,
      };
    // A missing start reads from byte 0 to the given end (live cov-writes writes.range-suffix: bytes=-3 answered 0-3), and a
    // list of ranges is unsatisfiable (writes.range-multiple).
    const text = String(range).trim();
    const match = /^bytes=(\d*)-(\d*)$/.exec(text);
    if (!match && !/^bytes=[\d-]+(?:,[\d-]+)+$/.test(text))
      throw plain(invalid('The Range header must be bytes=start-end.'));
    const start = Number(match?.[1] || 0);
    // A start past the end (or an end before the start) is native's 416 with the chunk-range code, not the generic range error.
    const unsatisfiable = () =>
      plain(
        new DataError(
          'Chunk range used in this call is either not valid or it is bigger than allowed 4 MB.',
          416,
          'InvalidRange',
          { innerCode: RANGE_INNER },
        ),
      );
    if (!match || start >= size) throw unsatisfiable();
    const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
    // A range reads at most one chunk (live cov8b-writes/1797669594674 writes.r8b-download-size.4194305.range.whole: 416 for
    // bytes 0-4194304, 206 for the 4194304 bytes of .4194304.range.whole).
    if (end < start || end - start + 1 > CHUNK_SIZE) throw unsatisfiable();
    return {
      status: 206,
      headers: {
        ...base,
        'Access-Control-Expose-Headers': fullImage ? EXPOSE_FULL_RANGE : EXPOSE_RANGE,
        'x-ms-chunk-size': String(CHUNK_SIZE),
        'OData-Version': '4.0',
        'Content-Range': `bytes ${start}-${end}/${size}`,
      },
      body: preview ? preview.subarray(start, end + 1) : await readStoredBytes(api, entry, { start, end }),
      contentType: servedType,
    };
  }

  async function clear(c, { mapping, id, column, kind }) {
    authorize(c, mapping, 'update', recordOf(store, mapping, id));
    authorizeColumn(c, mapping, column, 'update', id);
    await removeContent(c, mapping, { id, column, kind });
    return { status: 204 };
  }
  const removeContent = (c, mapping, { id, column, kind }) =>
    writeFiles((released) => {
      if (kind === 'image' && sendsUpdates(c, mapping))
        return updateFile(c, mapping, id, imageRemoval(mapping, id, column, null));
      if (kind === 'file' && sendsUpdates(c, mapping) && recordOf(store, mapping, id)[column] != null)
        return underPlatformMessage(store, 'DeleteFile', () =>
          updateFileColumn(c, mapping, id, { column, change: noFile(column) }),
        );
      const row = recordOf(store, mapping, id);
      // Native advances the row for every image DELETE, an empty column's too, and leaves it alone for an empty file column.
      const touches = kind === 'image' || row[column] != null;
      release(store, mapping, row, { column, kind }, released);
      if (touches) api.records.touchInternal(c, mapping.logicalName, row);
    }, c);

  /**
   * The file and image column entry for callers outside the Web API (the flow Dataverse connector's
   * GetEntityFileImageFieldContent and UpdateEntityFileImageFieldContent): store.recordPipeline.fileContentInternal(
   * { principal, operation: 'download' | 'upload', entity, id, column, size, content, fileName }) -> { statusCode, body }.
   * principal is an explicit local backend profile (local-organization-service.mjs): download needs its read grant on the
   * row, upload its update grant. Both run the Web API download and single-request upload closures (size limits, storage
   * routing, released bytes, the 204 of an empty image). A download answers the flow file shape { $content-type, $content }
   * (base64); an upload takes content as a Buffer, base64 text or that shape, and answers 204 with {}.
   * The connector's exact response shapes for these two actions are a guess.
   */
  // The portal Web API (webapi-handler.mjs fileColumnRequest) also calls it, with operation 'delete' (the column's DELETE)
  // and contentType (the upload's Content-Type), and caller ({ portal, identity }: who the change is stamped for); fileContentInternal.kindOf(entity, column) answers 'file', 'image' or null.

  /* NOSONAR: retain original await boundaries for concurrent operations */ async function fileContentInternal({
    principal,
    operation,
    entity,
    id,
    column,
    size = /** @type {unknown} */ (null),
    range = /** @type {unknown} */ (null),
    content = null,
    fileName = null,
    contentType = null,
    defaultName = false,
    portalImage = false,
    caller = null,
  } = {}) {
    validateServiceProfile(principal);
    const mapping = store.resolveMapping(entity);
    const found = fileColumn(mapping, column);
    if (!found) throw invalid(`'${column}' is not a file or image column of ${mapping.logicalName}.`);
    if (!guidKey(id)) throw invalid('The record id must be a GUID.');
    const row = recordOf(store, mapping, id);
    const download = operation === 'download';
    if (!download && operation !== 'upload' && operation !== 'delete')
      throw invalid('The file operation must be download, upload or delete.');
    authorizeGrant(store, principal, mapping.logicalName, download ? 'read' : 'update', row);
    if (operation === 'delete')
      return { statusCode: (await clear({ ...caller, authorized: true }, { mapping, id, ...found })).status, body: {} };
    const url = new URL(`http://localhost/${download && size === 'full' ? '?size=full' : ''}`);
    if (download) {
      const headers = typeof range === 'string' ? { range } : {};
      const answer = await downloadFile({ authorized: true, url, headers, portalImage }, { mapping, id, ...found });
      if (answer.status === 204) return { statusCode: 204, body: {} };
      const entry = filesRead(store)[row[column]];
      const bytes = Buffer.from(answer.body ?? []);
      // The served bytes' type (a re-encoded thumbnail's format), not the stored type.
      const type = answer.contentType ?? entry?.mimeType ?? 'application/octet-stream';
      // file: the stored entry's name, size and MIME type, for callers that send their own download headers (the portal /_api).
      return {
        statusCode: answer.status,
        body: { '$content-type': type, $content: bytes.toString('base64') },
        file: {
          name: entry?.name ?? column,
          size: answer.status === 206 ? Number(answer.headers['x-ms-file-size']) : bytes.length,
          mimeType: type,
        },
        ...(answer.status === 206 ? { headers: answer.headers } : {}),
      };
    }
    const shaped =
      content !== null && typeof content === 'object' && !Buffer.isBuffer(content) && !(content instanceof Uint8Array);
    const raw = shaped ? content.$content : content;
    if (raw == null) throw invalid('The file content is required.');
    const bytes =
      Buffer.isBuffer(raw) || raw instanceof Uint8Array ? Buffer.from(raw) : Buffer.from(String(raw), 'base64');
    // The stored image is the upload byte for byte, Exif included: size=full answers it unchanged and only the thumbnail
    // applies the Exif orientation (hosted sessions F1 files and F2 thumbs, runs a and b).
    if (portalImage && found.kind === 'image') assertSize(found.kind, maxBytes(found.kind, found.def), bytes.length);
    // defaultName (the portal /_api, whose documented sample sends no name): Untitled.txt for a file and an image, also over
    // a stored named file (hosted session F1 files runs a and b: a nameless image PUT; dec17-portal
    // r7-spare-config-ab-1797662242300 file-upload-without-name listed.a and listed.b: nameless PUT and PATCH on a file
    // column, before and after a named upload, and on an image column).
    const name = fileName || (defaultName ? 'Untitled.txt' : null);
    if (!name) throw invalid('x-ms-file-name is required.');
    const type = shaped ? content['$content-type'] : contentType;
    const answer = await upload(
      {
        ...caller,
        authorized: true,
        url,
        headers: { 'x-ms-file-name': name, ...(type ? { 'content-type': type } : {}) },
        bodyBuffer: bytes,
      },
      { mapping, id, ...found },
    );
    return { statusCode: answer.status ?? 204, body: {} };
  }
  const downloadFile = (c, target) => download(c, target);

  /**
   * The same content for a synchronous SDK call (a trusted plug-in handler's organization service,
   * local-organization-service.mjs `file`), which has checked the row access and holds the savepoint: { operation:
   * 'download' | 'upload' | 'delete', entity, id, column, fileName, bytes, contentType }. A download answers { fileName,
   * contentType, content } (base64), or null for an empty column. The size, type, name and column security checks are the
   * Web API's. The call cannot wait for a storage provider: an upload keeps its bytes in state and the storage routing
   * moves them once the transaction has committed; a download reads a provider through its readSync. A caller with
   * sendsFileUpdates (the save of a portal form) gets the messages of the Web API requests and waits for the promise.
   */
  function fileContentSyncInternal(c, { operation, entity, id, column, fileName = null, bytes, contentType = null }) {
    const mapping = store.resolveMapping(entity);
    const found = fileColumn(mapping, column);
    if (!found) throw invalid(`'${column}' is not a file or image column of ${mapping.logicalName}.`);
    const row = recordOf(store, mapping, id);
    authorizeColumn(c, mapping, column, operation === 'download' ? 'read' : 'update', id);
    if (operation === 'download') return heldContent(heldFile(store, mapping, row, column));
    const entry = operation === 'upload' ? uploadedEntry(mapping, id, found, { fileName, bytes, contentType }) : null;
    if (!entry && row[column] == null) return null;
    if (c.sendsFileUpdates && !isElastic(mapping)) {
      // The undo of the caller's transaction must also cover the stored bytes.
      store.promoteRowTransaction();
      const joined = { ...c, joins: true };
      if (!entry) return removeContent(joined, mapping, { id, column, kind: found.kind });
      const sent = fileUuid();
      store.onCommit(() => {
        if (routed(fileKey(sent))) storage().moveInline?.(sent);
      });
      return sendContent(joined, mapping, { id, column, kind: found.kind, entry, fileId: sent });
    }
    store.promoteRowTransaction();
    const current = recordOf(store, mapping, id),
      fileId = fileUuid(),
      released = [];
    if (entry) place(store, mapping, current, { column, kind: found.kind, entry, fileId }, released);
    else release(store, mapping, current, { column, kind: found.kind }, released);
    api.records.touchInternal(c, mapping.logicalName, current);
    store.onCommit(() => {
      if (released.length) storage()?.released(released);
      if (entry && routed(fileKey(fileId))) storage().moveInline?.(fileId);
    });
    return null;
  }
  function heldContent(entry) {
    if (!entry) return null;
    const facts = { fileName: entry.name, contentType: entry.mimeType };
    if (entry.data != null) return { ...facts, content: entry.data };
    const provider = storage()?.files;
    if (!provider?.readSync)
      throw new DataError(
        'The storage provider that holds the file has no synchronous read (readSync).',
        501,
        'SdkFileDownloadUnsupported',
      );
    return { ...facts, content: provider.readSync(entry.key).toString('base64') };
  }
  function uploadedEntry(mapping, id, { column, kind, def }, { fileName, bytes, contentType }) {
    if (typeof fileName !== 'string' || !fileName) throw invalid('A file name is required.');
    if (!(bytes instanceof Uint8Array)) throw invalid('The file content must be a Buffer or a Uint8Array.');
    if (kind === 'file') assertExtensionAllowed(store.state, fileName);
    const body = Buffer.from(bytes);
    const entry = prepared({
      logical: mapping.logicalName,
      id,
      column,
      kind,
      def,
      name: fileName,
      size: body.length,
      head: body,
      mimeType: contentType,
      now: clock(),
    });
    entry.data = body.toString('base64');
    return entry;
  }
  // The files of a row, read before the transaction that copies them to another row with fileContentSyncInternal.
  async function filesOfRowInternal(entity, id) {
    const mapping = store.resolveMapping(entity),
      row = recordOf(store, mapping, id),
      files = [];
    for (const { column, kind } of mediaColumns(mapping)) {
      const entry = kind === 'file' ? heldFile(store, mapping, row, column) : null;
      if (!entry) continue;
      const bytes = Buffer.from(await readStoredBytes(api, entry));
      files.push({ column, fileName: entry.name, contentType: entry.mimeType, bytes });
    }
    return files;
  }
  fileContentInternal.kindOf = (entity, column) => fileColumn(store.resolveMapping(entity), column)?.kind ?? null;
  api.records.fileContentInternal = fileContentInternal;
  api.records.fileContentSyncInternal = fileContentSyncInternal;
  api.records.filesOfRowInternal = filesOfRowInternal;

  // Synchronous without a storage route; a routed write returns the provider puts' promise (awaited inside the write).
  function beforeWriteImage(c, { mapping, operation, data, existing, files, puts, column, def }) {
    if (!data || !Object.hasOwn(data, column)) return;
    // Text without a character clears the image.
    const value = typeof data[column] === 'string' && !data[column].trim() ? null : data[column];
    // Bytes of no supported format are refused before anything else is.
    if (typeof value === 'string' && BASE64.test(value) && !sniffImage(Buffer.from(value, 'base64')))
      throw c?.route?.kind === 'property'
        ? imageFailure(mapping.logicalName, existing?.[mapping.idColumn], column)
        : invalid('Invalid argument.');
    if (operation === 'create' && value != null && !isPrimary(mapping, column, def)) {
      throw invalid(
        `Non-primary image attribute ${column} of entity ${mapping.logicalName} is not allowed to upload during Create operation.`,
        NON_PRIMARY_INNER,
      );
    }
    // The replaced or cleared image is released in afterWrite, once the row write has landed.
    if (value == null) {
      data[column] = null;
      return;
    }
    const id = existing?.[mapping.idColumn] ?? data[mapping.idColumn] ?? null;
    // Record writes answer a malformed base64 value with the payload-converter error, quoting the literal (stack trace omitted).
    if (typeof value !== 'string' || !BASE64.test(value)) {
      throw new DataError(
        "Error identified in Payload provided by the user for Entity :'', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : Microsoft.OData.ODataException: Cannot convert the literal '" +
          String(value) +
          "' to the expected type 'Edm.Binary'. ---> System.FormatException: The input is not a valid Base-64 string as it contains a non-base 64 character, more than two padding characters, or an illegal character among the padding characters.",
        400,
        'InvalidRequest',
        { innerCode: BASE64_INNER },
      );
    }
    const bytes = Buffer.from(value, 'base64');
    const fileId = fileUuid();
    // A record write is held to MaxSizeInKB only by a column that stores the full image (CanStoreFullImage), primary or
    // not (live cov4-writes-defs writes.r4-image-json-over-size-primary-vs-full-image.*, r4-image-json-primary-far-over-
    // limit.*; cov2-writes writes.image-json-over-max-size; cov2-writes-defs writes.image-upload-over-max-size.small-limit.json).
    const entry = (files[fileId] = prepared({
      logical: mapping.logicalName,
      id,
      column,
      kind: 'image',
      def,
      name: column,
      size: bytes.length,
      head: bytes,
      now: clock(),
      sized: def?.canStoreFullImage === true,
    }));
    if (routed(fileKey(fileId))) {
      storage().holdWrite?.(fileKey(fileId));
      puts.push(keep(entry, fileId, bytes));
    } else entry.data = bytes.toString('base64');
    keepImageId(store, entry, existing?.[column]);
    data[column] = fileId;
  }

  // An ordinary write never changes a file: the value it sends for a file column, the id of any file or null, is accepted
  // and left out (recorded 2026-12-22, two runs, Web API and SOAP: parity suites upstream-file-column-values). Only the
  // file routes and messages, a form's upload, a rule's file operations and the internal writers (fileContentSyncInternal)
  // put a file on a row or remove it. Column security still refuses a secured column.
  function ignoreFileValue(c, { mapping, operation, data, existing, column }) {
    const recordId = operation === 'update' ? (existing?.[mapping.idColumn] ?? c?.target?.id) : undefined;
    const fls = api.fieldSecurity;
    if (fls && !fls.canWrite(c?.user, mapping.logicalName, column, operation, recordId))
      throw fieldDenied(operation, c?.user, column, mapping.logicalName);
    delete data[column];
  }

  // The site's forms (c.portal) have no recording for such a value yet: null removes the file, the id of the row's own file
  // is kept and any other id is refused, since two rows never share a file. The site's Web API leaves file columns out of a
  // write before it gets here (webapi-policy.mjs prepareWrite).
  function beforePortalFile(c, { mapping, data, existing, column, def }) {
    if (data[column] == null) {
      data[column] = null;
      return;
    }
    const fileId = guidKey(data[column]),
      held = existing?.[column];
    if (fileId && fileId === guidKey(held)) {
      data[column] = held;
      return;
    }
    const entry = fileId && Object.hasOwn(filesRead(store), fileId) ? filesRead(store)[fileId] : null,
      rowId = existing?.[mapping.idColumn] ?? data[mapping.idColumn];
    // The caller's own temporary upload has no row yet: this write gives it one.
    const temporary = entry?.entity === null && entry.creator === c?.user?.systemuserid;
    if (!temporary && !(entry?.entity != null && entry.recordId != null && ownedBy(entry, mapping, column, rowId)))
      throw invalid(
        `The file id sent for '${column}' is not the file of this ${mapping.logicalName} row. Upload the file to the row instead.`,
      );
    if (temporary) assertSize('file', maxBytes('file', def), storedSize(entry));
    data[column] = fileId;
  }

  // The files the rows of a transaction held before it wrote them: Map(table/row -> Set of file ids) by outermost
  // transaction. A write can run inside another one of the same row (a plug-in step), so the ids stay until it ends.
  const heldBefore = new WeakMap();
  function heldIn(mapping, id) {
    let boundary = store.pluginRollbackBoundary;
    while (boundary?.parent) boundary = boundary.parent;
    const owner = boundary ?? store,
      rows = heldBefore.get(owner) ?? heldBefore.set(owner, new Map()).get(owner),
      key = `${mapping.logicalName}/${guidKey(id)}`;
    return rows.get(key) ?? rows.set(key, new Set()).get(key);
  }
  const noteHeld = (mapping, row, columns) => {
    for (const { column } of columns) if (row[column]) heldIn(mapping, row[mapping.idColumn]).add(row[column]);
  };

  function beforeWrite(c, mapping, { operation, data, existing }) {
    if (operation !== 'create' && operation !== 'update') return;
    const columns = mediaColumns(mapping);
    if (!columns.length) return;
    const files = filesOf(store),
      puts = [];
    if (existing) noteHeld(mapping, existing, columns);
    for (const { column, kind, def } of columns)
      if (kind !== 'file') beforeWriteImage(c, { mapping, operation, data, existing, files, puts, column, def });
      else if (data && Object.hasOwn(data, column))
        (c?.portal ? beforePortalFile : ignoreFileValue)(c, { mapping, operation, data, existing, column, def });
    return puts.length ? Promise.all(puts).then(() => undefined) : undefined;
  }

  // Whether the value of a file column in a portal write is one that beforePortalFile let through.
  const takenFromPortal = (c, value) => c?.portal && (value == null || filesRead(store)[value]?.entity === null);

  // The row as the plug-in steps left it, before it is stored: a file column that a step set in the Target is ignored too.
  // A portal write keeps what beforePortalFile let through: null, or a temporary upload that has no row yet.
  // The change of a file or image route stands, whatever a step sets for the column (not recorded).
  function keepFiles(c, mapping, { row, previous, options }) {
    if (!store.pluginPipeline) return;
    const change = options?.fileChange?.row ?? {};
    Object.assign(row, change);
    for (const { column, kind } of mediaColumns(mapping)) {
      if (kind === 'image' && Object.hasOwn(options?.fileChange?.target ?? {}, `${column}id`))
        delete row[`${column}id`];
      if (Object.hasOwn(change, column)) continue;
      if (kind !== 'file' || (row[column] ?? null) === (previous?.[column] ?? null)) continue;
      if (takenFromPortal(c, row[column])) continue;
      if (previous && Object.hasOwn(previous, column)) row[column] = previous[column];
      else delete row[column];
    }
  }

  // Runs in the transaction of a create or update, once the row is written. A create stored its images before the record
  // had an id, so the id is filled in here; then every file or image this transaction replaced or cleared is released.
  function afterWrite(_c, mapping, { operation, id }) {
    if (operation !== 'create' && operation !== 'update') return;
    const columns = mediaColumns(mapping);
    if (!columns.length) return;
    const { row, rows, index } = rowFinder(mapping)(id);
    if (!row) return;
    const files = filesOf(store);
    for (const { column, kind } of columns) {
      const entry = row[column] ? files[row[column]] : null;
      if (entry && entry.entity == null) Object.assign(entry, { entity: mapping.logicalName, recordId: id, column });
      else if (entry && kind === 'image') entry.recordId = id;
      // A file column without a file has no file name.
      if (kind === 'file' && row[column] == null && row[`${column}_name`] != null)
        store.mutateRow(mapping.logicalName, rows, index, { [`${column}_name`]: null });
    }
    noteHeld(mapping, row, columns);
    releaseLeft(mapping, row, id, columns);
  }

  // Deletes the files of a row that this transaction found in it and that its columns no longer name.
  function releaseLeft(mapping, row, id, columns) {
    const files = filesOf(store),
      held = heldIn(mapping, id),
      released = [];
    const own = (entry) => columns.some(({ column }) => entry.column === column && ownedBy(entry, mapping, column, id));
    for (const { column } of columns) held.delete(row[column]);
    for (const fileId of held) {
      if (!files[fileId] || !own(files[fileId])) continue;
      held.delete(fileId);
      released.push(fileKey(fileId));
      delete files[fileId];
    }
    if (released.length) storage()?.released(released);
  }

  // Finds the stored rows of a table by id: id -> { row, rows, index }. An elastic id can stand in several partitions, and
  // a stored id can carry braces: both take the first row whose id is this one, from a map built once.
  function rowFinder(mapping) {
    const rows = store.tableRows(mapping.logicalName),
      elastic = /^elastic$/i.test(mapping.tableType ?? '');
    let places = null;
    const scanned = (key) => {
      if (!places) {
        places = new Map();
        for (const [index, row] of rows.entries()) {
          const id = guidKey(row[mapping.idColumn]);
          if (id && !places.has(id)) places.set(id, index);
        }
      }
      return places.get(key) ?? -1;
    };
    return (id) => {
      const key = guidKey(id);
      let index = key && !elastic ? store.rowIndex(mapping, rows, key) : -1;
      if (key && index < 0) index = scanned(key);
      return { row: index < 0 ? undefined : rows[index], rows, index };
    };
  }

  // Read returns image columns as base64 with the companion columns Dataverse adds.
  function projectImage(c, mapping, row, column, raw, files, { key, whole, leads, ordered }) {
    const direct = Boolean(c.dataverseHttpReader) && !c.portal;
    const parts = [`${column}id`, `${column}_timestamp`, `${column}_url`];
    if (!Object.hasOwn(row, column) && !(direct && parts.some((name) => Object.hasOwn(row, name)))) return;
    const asked = Object.hasOwn(row, column);
    const fileId = raw?.[column] ?? null;
    const entry = fileId ? files[fileId] : null;
    if (asked) writeImage(c, mapping, row, column, entry, key);
    // An id the rows are only ordered by comes alone (live open44 order.imageiddesc.*).
    const together = leads && !ordered?.includes(parts[0]);
    if (direct) return projectDirectImageParts(c, mapping, row, column, { raw, fileId, entry, parts, whole, together });
    projectPortalImageParts(mapping, row, column, fileId, entry);
  }

  // A direct read answers the parts of an image column it names, or all of them for a whole row.
  function projectDirectImageParts(c, mapping, row, column, { raw, fileId, entry, parts, whole, together }) {
    const held = entry ? partsOf(mapping, column, fileId, entry, raw[mapping.idColumn]) : {};
    const named = whole ? parts : parts.filter((name) => Object.hasOwn(row, name));
    // The id comes with the other parts when the row, or the first one of its list, holds an image (live open31 list.*,
    // item.*, q17w media.select.1).
    const answered = named.includes(parts[0]) && together ? parts : named;
    for (const name of parts) {
      if (answered.includes(name)) row[name] = held[name] ?? raw?.[name] ?? null;
      else delete row[name];
    }
    const stamp = held[parts[1]];
    if (stamp && answered.includes(parts[1]) && c.include?.(FORMATTED.slice(1)))
      row[`${parts[1]}${FORMATTED}`] = formattedValue(stamp, { dataverseType: 'bigint' }, store.state.settings);
  }

  // An image as a row answers it: its base64 under `name`, read before the response leaves when a provider holds it.
  function writeImage(c, mapping, row, name, entry, key) {
    const direct = Boolean(c.dataverseHttpReader) && !c.portal;
    // A direct read answers the thumbnail, as the raw value does (live open27 property.006).
    const shown = async () => {
      const bytes = await readStoredBytes(api, entry);
      return (direct && thumbnailOf(entry.mimeType, bytes)) || bytes;
    };
    if (entry && direct && entry.data != null) {
      const bytes = Buffer.from(entry.data, 'base64');
      row[name] = Buffer.from(thumbnailOf(entry.mimeType, bytes) ?? bytes).toString('base64');
    } else if (entry?.data == null && entry?.key)
      deferBytes(c, row, name, async () => {
        // A blob the provider no longer has reads as null with a diagnostic, like storage routing (STORAGE_OBJECT_MISSING).
        try {
          return Buffer.from(await shown()).toString('base64');
        } catch (error) {
          if (error?.code !== 'NotFound') throw error;
          storageByApi.get(api)?.missing?.(mapping.logicalName, key, entry.key);
          return null;
        }
      });
    else row[name] = entry ? entry.data : null;
  }
  // The images a FetchXML row names hold their file's id until here.
  function projectFetchedImages(c, row, columns) {
    const files = filesRead(store);
    for (const { key, entity } of columns) {
      if (row[key] == null) continue;
      const entry = files[row[key]];
      writeImage(c, store.resolveMapping(entity), row, key, entry, entry?.recordId);
      if (row[key] == null) delete row[key];
    }
  }
  // An image written as it already is gets a new moment and nothing else (live open31 id.propertyAgain, id.uploadAgain).
  const restampImage = (row, column) => {
    const entry = filesOf(store)[row[column]];
    if (!entry) return;
    const now = clock();
    entry.createdOn = new Date(now).toISOString();
    entry.ticks = imageTicks(now);
  };

  // The image columns of each table a request projects: a page calls the hook per row, a wide table is searched once.
  const projectedImages = new WeakMap();
  const imagesOf = (c, mapping) => {
    if (!projectedImages.has(c)) projectedImages.set(c, new Map());
    const tables = projectedImages.get(c);
    if (!tables.has(mapping)) tables.set(mapping, imageColumns(mapping));
    return tables.get(mapping);
  };

  function project(c, mapping, formatted, { whole = false, lead = null, ordered = [] } = {}) {
    const images = imagesOf(c, mapping);
    if (!images.length) return;
    const files = filesRead(store);
    const names = images.flatMap(([column]) => [column, `${column}id`, `${column}_timestamp`, `${column}_url`]);
    let first, find;
    for (const row of [].concat(formatted ?? []) /* NOSONAR: preserve concat spreadability semantics */) {
      // Only a row that names an image, or a part of one, needs its stored row.
      if (!row || typeof row !== 'object' || !names.some((name) => Object.hasOwn(row, name))) continue;
      const key = guidKey(row[mapping.idColumn]);
      find ??= rowFinder(mapping);
      const raw = key ? find(key).row : undefined;
      if (lead != null) first ??= find(lead).row ?? {};
      for (const [column] of images)
        projectImage(c, mapping, row, column, raw, files, {
          key,
          whole,
          leads: files[(lead == null ? raw : first)?.[column]] != null,
          ordered,
        });
    }
  }

  // Annotation and attachment block messages. Their size limit is platform-settings assertAttachmentSize (MaxUploadFileSize
  // against the Base64 length, /_sim overrides honoured), checked per block here and again by the record pipeline at commit.
  // Initialize*BlocksUpload takes Target and answers a continuation token. The session fixes whether a note is new. A Target of the table
  // being created is the new row itself, with its id and lookups (live operations-actions CommitAnnotationBlocksUpload.success
  // answers the Target's annotationid); a Target of another table is the row the new one regards (a guess).
  // The caller needs the create privilege for both steps; the row's owner is tested when the commit writes it.
  const authorizeRowUpload = (c, logical) =>
    principals.authorize({ user: c.user, entity: logical, operation: 'create', privilegeOnly: true });
  function initBlocksUpload(c, logical, name) {
    const input = bodyOf(c);
    const { mapping, id } = targetOf(store, input.Target, logical);
    authorizeRowUpload(c, logical);
    const own = mapping.logicalName === logical;
    const token = uuid(),
      rowId = own ? (id ?? uuid()) : uuid();
    openSession(token, {
      mode: 'blocks',
      entity: mapping.logicalName,
      id,
      role: logical,
      kind: 'file',
      def: {},
      name: null,
      blockLength: null,
      bytes: 0,
      blocks: new Map(),
      rowId,
      own,
      // Only a note already present at initialization can be replaced. A create racing another create stays a create.
      existingNote:
        own && logical === 'annotation' && id != null && store.rowIndex(mapping, store.tableRows(logical), id) >= 0,
      creator: c.user?.systemuserid,
      // Keep the staged bytes separate from the committed file until the row transaction succeeds.
      key: `annotations/${guidKey(rowId)}/${own ? randomInt(2, 2 ** 47) : 1}`,
    });
    return reply(c, name, { FileContinuationToken: token });
  }

  // Live cov12-writes/1797712228306 writes.r12-note-blocks-update-existing (.no-file, .columns, .same-name) and
  // cov14-notes/1797787298783 notes.first and notes.second: commit returns the existing id, and the read of that id
  // holds the new bytes, keeping omitted columns. The update needs the same caller, target and ordinary write checks.
  function noteToReplace(c, session, target) {
    if (!session.existingNote) return null;
    const { mapping, id } = targetOf(store, target);
    if (
      session.creator !== c.user?.systemuserid ||
      mapping.logicalName !== 'annotation' ||
      !sameGuid(session.rowId, id)
    )
      throw invalid('The file upload session is not valid.');
    const previous = recordOf(store, mapping, id);
    authorize(c, mapping, 'update', previous);
    return previous;
  }

  function writeBlockRow(c, logical, session, target, row, body) {
    if (session.existingNote) {
      return writeFiles((released) => {
        const previous = recordOf(store, store.resolveMapping(logical), session.rowId);
        const changes = api.records.authorizeRowBinds(c, logical, target, previous);
        const priorKey = blobKeyOf(logical, previous);
        if (priorKey) {
          released.push(priorKey);
          row.__blobkey ??= null;
        }
        Object.assign(changes, row, { documentbody: body, isdocument: true });
        return api.records.updateInternal(c, logical, session.rowId, changes);
      });
    }
    fillBlocksRow(row, logical, session, target, body);
    // The create checks the lookup values and the owner.
    if (session.own) api.records.authorizeRowBinds(c, logical, row);
    return write(() => createThroughPipeline(api, c, logical, row));
  }

  // Commit writes one row (annotation or activitymimeattachment) regarding the session's Target, with the joined bytes as base64
  // text, through the record write pipeline (blocked extensions and MIME types, size, ownership, plug-ins, audit, hooks, events).
  // The commit's Target carries filename and mimetype; FileName/MimeType parameters are also read. The mimetype falls
  // back to the file name's extension. objectid (and an attachment's activityid) is the lookup { id, logical_name } of the session's
  // Target, as other note writers store it. The activityid mapping is a guess.
  async function commitRowBlocks(c, logical, name) {
    const input = bodyOf(c);
    const token = String(input.FileContinuationToken ?? '');
    // live operations-actions Commit{Annotation,Attachment}BlocksUpload.absent
    if (liveSession(token)?.mode !== 'blocks') throw invalid('Invalid FileContinuationToken provided', '0x80040216');
    const session = sessionOf(token, 'blocks');
    if (session.role !== logical) {
      assertAttachmentObject(logical, input.Target);
      throw invalid('The file upload session is not valid.');
    }
    const list = Array.isArray(input.BlockList) ? input.BlockList : [];
    const parts = list.map((blockId) => session.blocks.get(String(blockId)));
    if (!list.length) throw invalid('BlockList names a block that was not uploaded.');
    // A block that was never uploaded fails unnamed (live cov6-writes writes.r6-annotation-commit-unknown-block).
    if (parts.some((part) => part === undefined) /* NOSONAR: retain sparse-array behavior */)
      throw invalid(UNEXPECTED, UNDECRYPTED_INNER);
    assertTargetTakesFile(store, input.Target, logical);
    // An attachment's commit creates its row, so a Target without its activity is refused as a create is, also when it
    // names an attachment that exists (live cov12-writes/1797712228306 writes.r12-note-blocks-update-existing.attachment,
    // .no-file and .columns; cov6-writes writes.r6-annotation-commit-unknown-block.other-role).
    if (session.own) assertAttachmentObject(logical, input.Target);
    authorizeRowUpload(c, logical);
    const target = input.Target && typeof input.Target === 'object' ? input.Target : {};
    const previous = noteToReplace(c, session, target);
    const filename = input.FileName ?? target.filename ?? previous?.filename ?? null;
    const mimetype =
      input.MimeType ?? target.mimetype ?? previous?.mimetype ?? mimeOfName(filename) ?? 'application/octet-stream';
    assertSessionSize(
      session,
      parts.reduce((total, part) => total + sizeOf(part), 0),
    );
    // A routed session's blocks are committed by the provider; the row carries the key and the routing hooks serve the column.
    const unhold = hold(session.key);
    let size;
    try {
      const joined = await joinBlocks(session, list, mimetype);
      size = joined.size;
      const body = joined.bytes ? joined.bytes.toString('base64') : null;
      const row = { filesize: size, filename, mimetype, ...(joined.bytes ? {} : { __blobkey: session.key }) };
      await writeBlockRow(c, logical, session, target, row, body);
    } finally {
      unhold();
    }
    const id = session.rowId;
    endUpload(token, session, () => sessions.delete(token));
    // A note's answer names the row first, an attachment's its size first (live cov12-writes/1797712228306
    // writes.r12-note-blocks-update-existing.fresh and .attachment.fresh; cov9-writes/1797673579065
    // writes.r9-attachment-blocks-round-trip.commit).
    const answer =
      logical === 'annotation'
        ? { AnnotationId: id, FileSizeInBytes: size }
        : { FileSizeInBytes: size, ActivityMimeAttachmentId: id };
    return reply(c, name, answer);
  }

  // Initialize*BlocksDownload takes Target (the annotation or activitymimeattachment row).
  async function initBlocksDownload(c, logical, column, name) {
    const input = bodyOf(c);
    const { mapping: given, id } = targetOf(store, input.Target);
    // The Target's id is read as a row of the message's table, whatever its type (live operations-actions
    // Initialize{Annotation,Attachment}BlocksDownload.absent name the table as below).
    const mapping = given.logicalName === logical ? given : store.resolveMapping(logical);
    const row = store.tableRows(logical).find((r) => sameGuid(r[mapping.idColumn], id));
    if (!row) throw missing(`Entity '${NOT_FOUND_NAMES[logical] ?? logical}' With Id = ${id} Does Not Exist`);
    authorize(c, mapping, 'read', row);
    const key = row[column] == null ? blobKeyOf(logical, row) : null;
    if (row[column] == null && !key) {
      // A note without a document (live cov5-writes writes.r5-annotation-download-no-document), an attachment without a body
      // (live cov9-writes/1797673579065 writes.r9-attachment-blocks-round-trip.no-body).
      throw invalid(`Invalid file records found for requested ${logical}`, '0x80072524');
    }
    const size = key
      ? ((await providerOf(key).head(key))?.size ?? 0)
      : Buffer.from(String(row[column]), 'base64').length;
    const token = uuid();
    openSession(token, {
      mode: 'download',
      fileId: null,
      ...(key ? { key, size } : { data: row[column] }),
      entity: logical,
      id,
    });
    return reply(c, name, {
      FileContinuationToken: token,
      FileSizeInBytes: size,
      FileName: row.filename ?? '',
    });
  }

  const actions = {
    async InitializeTemporaryFileBlocksUpload(c) {
      const input = bodyOf(c),
        size = Number(input.FileSize),
        name = String(input.FileName ?? '');
      if (!name || !Number.isInteger(size) || size <= 0)
        throw invalid('FileName and a positive FileSize are required.');
      assertSize('file', maxBytes('file', {}), size);
      const token = uuid(),
        recordId = uuid(),
        fileId = uuid();
      openSession(token, {
        mode: 'blocks',
        entity: null,
        id: recordId,
        column: null,
        kind: 'file',
        def: {},
        name,
        expectedSize: size,
        creator: c.user?.systemuserid,
        blockLength: null,
        bytes: 0,
        blocks: new Map(),
        fileId,
        key: fileKey(fileId),
      });
      return reply(c, 'InitializeTemporaryFileBlocksUpload', { FileContinuationToken: token, RecordId: recordId });
    },
    async InitializeAnnotationBlocksUpload(c) {
      return initBlocksUpload(c, 'annotation', 'InitializeAnnotationBlocksUpload');
    },

    async InitializeAttachmentBlocksUpload(c) {
      return initBlocksUpload(c, 'activitymimeattachment', 'InitializeAttachmentBlocksUpload');
    },

    async CommitAnnotationBlocksUpload(c) {
      return commitRowBlocks(c, 'annotation', 'CommitAnnotationBlocksUpload');
    },

    async CommitAttachmentBlocksUpload(c) {
      return commitRowBlocks(c, 'activitymimeattachment', 'CommitAttachmentBlocksUpload');
    },

    async InitializeAnnotationBlocksDownload(c) {
      return initBlocksDownload(c, 'annotation', 'documentbody', 'InitializeAnnotationBlocksDownload');
    },

    async InitializeAttachmentBlocksDownload(c) {
      return initBlocksDownload(c, 'activitymimeattachment', 'body', 'InitializeAttachmentBlocksDownload');
    },

    async InitializeFileBlocksUpload(c) {
      const input = bodyOf(c);
      const { mapping, id } = targetOf(store, input.Target);
      const found = fileColumn(mapping, input.FileAttributeName);
      if (!found) throw notAFileColumn(mapping, input.FileAttributeName);
      const name = String(input.FileName ?? '');
      if (!name) throw invalid('FileName is required.');
      refuseQuotedName(c, name);
      authorize(c, mapping, 'update', recordOf(store, mapping, id));
      authorizeColumn(c, mapping, found.column, 'update', id);
      // live cov6-writes writes.r6-file-column-blocked-extension.blocks.init refused an .exe before a session opened.
      if (found.kind === 'file') assertExtensionAllowed(store.state, name);
      const token = uuid(),
        fileId = uuid();
      openSession(token, {
        mode: 'blocks',
        entity: mapping.logicalName,
        id,
        ...found,
        name,
        blockLength: null,
        bytes: 0,
        blocks: new Map(),
        fileId,
        key: fileKey(fileId),
        grantee: c.user, // The caller a signed upload URL for this session acts for (its anonymous PUT has no caller).
      });
      return reply(c, 'InitializeFileBlocksUpload', { FileContinuationToken: token });
    },

    async UploadBlock(c) {
      const input = bodyOf(c);
      // A download token takes a block and stores nothing (live cov5-writes writes.r5-blocks-token-wrong-mode).
      const download = liveSession(String(input.FileContinuationToken ?? ''));
      if (download?.mode === 'download') {
        authorizeSession(c, download, 'read');
        return { status: 204 };
      }
      const session = sessionOf(input.FileContinuationToken, 'blocks');
      authorizeSession(c, session, 'update');
      // A BlockId that is empty, no base64 or over 64 bytes fails unnamed and leaves the session as it was (live cov5-writes
      // writes.r5-blocks-blockid-shapes, .long, .text).
      const sentId = String(input.BlockId ?? '');
      if (!sentId || !BASE64.test(sentId) || sentId.length % 4 !== 0) throw invalid(UNEXPECTED, UNDECRYPTED_INNER);
      const blockId = Buffer.from(sentId, 'base64');
      if (blockId.length > BLOCK_ID_LIMIT) throw invalid(UNEXPECTED, UNDECRYPTED_INNER);
      const block = Buffer.from(String(input.BlockData ?? ''), 'base64');
      // A BlockId of another length than the file's first one fails unnamed (live cov2-writes
      // writes.blocks-upload-blockid-length-mismatch).
      if (session.blockLength !== null && blockId.length !== session.blockLength)
        throw invalid(UNEXPECTED, UNDECRYPTED_INNER);
      // A block over 4 MB is refused by its size (live cov3-writes writes.blocks-upload-over-4mb).
      if (block.length > BLOCK_LIMIT)
        throw invalid(
          `Invalid file chunk size: ${mb(block.length)} MB. Maximum chunk size supported: ${mb(BLOCK_LIMIT)} MB.`,
          '0x80090008',
        );
      // Note and attachment blocks count against the attachment rule as they arrive; a file or image column's limit is
      // checked when the blocks are committed (live cov3-writes writes.blocks-upload-exactly-4mb took a 4 MB block for a
      // 1 MB column and refused the commit). A re-sent BlockId replaces its earlier bytes.
      const replaced = sizeOf(session.blocks.get(String(input.BlockId)));
      if (session.role) assertSessionSize(session, session.bytes - replaced + block.length);
      reserve(session, session.bytes - replaced + block.length);
      await stageBlock(session, String(input.BlockId), block);
      session.bytes += block.length - replaced;
      session.blockLength ??= blockId.length;
      return { status: 204 };
    },

    async CommitFileBlocksUpload(c) {
      const input = bodyOf(c);
      const token = String(input.FileContinuationToken ?? '');
      const session = sessionOf(token, 'blocks');
      const list = Array.isArray(input.BlockList) ? input.BlockList : [];
      const parts = list.map((blockId) => session.blocks.get(String(blockId)));
      // Live cov2-writes writes.blocks-commit-unknown-block.
      if (!list.length || parts.some((part) => part === undefined) /* NOSONAR: retain sparse-array behavior */)
        throw invalid(
          'Commit file operation failed. Either the specified block list is invalid or some chunk(s) are missing to upload.',
          '0x80090006',
        );
      const mapping = session.entity ? store.resolveMapping(session.entity) : null;
      if (mapping) authorize(c, mapping, 'update', recordOf(store, mapping, session.id));
      else if (session.creator !== c.user?.systemuserid) throw invalid('The file continuation token is not valid.');
      authorizeSession(c, session, 'update');
      const listed = parts.reduce((total, part) => total + sizeOf(part), 0);
      if (session.expectedSize != null && listed !== session.expectedSize)
        throw invalid('The uploaded size does not match FileSize.');
      const fileId = session.fileId,
        unhold = hold(session.key);
      let size;
      try {
        if (mapping && routed(session.key)) await rowIsFree(mapping, session.id);
        const joined = await joinBlocks(session, list, input.MimeType);
        size = joined.size;
        const entry = prepared({
          logical: session.entity,
          id: session.id,
          column: session.column,
          kind: session.kind,
          def: session.def,
          name: input.FileName || session.name,
          size,
          head: joined.head,
          mimeType: input.MimeType,
          now: clock(),
        });
        if (joined.bytes) entry.data = joined.bytes.toString('base64');
        else entry.key = session.key;
        if (mapping)
          await placeOn(c, mapping, {
            id: session.id,
            column: session.column,
            kind: session.kind,
            entry,
            fileId,
            messages: session.kind === 'file' && !c.portal && !isElastic(mapping),
          });
        else
          await writeFiles(() => {
            filesOf(store)[fileId] = { ...entry, creator: session.creator };
          });
      } finally {
        unhold();
      }
      // The token stays open for a new upload into a file of its own; the committed blocks are gone (live cov5-writes
      // writes.r5-blocks-token-after-commit: the same list again is refused, new blocks commit).
      const next = uuid();
      endUpload(token, session, () =>
        Object.assign(session, {
          blocks: new Map(),
          bytes: 0,
          blockLength: null,
          joined: null,
          fileId: next,
          key: fileKey(next),
        }),
      );
      return reply(c, 'CommitFileBlocksUpload', { FileId: fileId, FileSizeInBytes: size });
    },

    async InitializeFileBlocksDownload(c) {
      const input = bodyOf(c);
      const { mapping, id } = targetOf(store, input.Target);
      const found = fileColumn(mapping, input.FileAttributeName);
      // A column that is no file or image, or no column at all, is named as an invalid file attribute (live cov7-writes
      // writes.r7-file-blocks-download-non-file-column, .absent).
      if (!found) throw invalid(`Invalid File Attribute Name: [${input.FileAttributeName}].`, '0x80090007');
      const row = recordOf(store, mapping, id);
      authorize(c, mapping, 'read', row);
      authorizeColumn(c, mapping, found.column, 'read', id);
      const entry = heldFile(store, mapping, row, found.column);
      // A thumbnail-only image column stores no file to download.
      if (entry && found.kind === 'image' && found.def?.canStoreFullImage !== true)
        throw missing(
          `No FileAttachment records found for imagedescriptorId: ${row[found.column]} for image attribute: ${found.column} of ${mapping.logicalName} record with id ${id}`,
        );
      // An empty column (live cov2-writes writes.blocks-download-empty-file, cov2-writes-defs
      // writes.tmpimage-full-download.primary.blocks for an image).
      if (!entry)
        throw missing(
          found.kind === 'image'
            ? `No ImageDescriptor records found for image attribute :${found.column} of ${mapping.logicalName} record with id ${id}`
            : `No file attachment found for attribute: ${found.column} EntityId: ${id}.`,
        );
      const token = uuid();
      openSession(token, {
        mode: 'download',
        fileId: row[found.column],
        entity: mapping.logicalName,
        id,
        column: found.column,
      });
      return reply(c, 'InitializeFileBlocksDownload', {
        FileSizeInBytes: entry.size,
        FileName: entry.name,
        FileContinuationToken: token,
        IsChunkingSupported: true,
      });
    },

    async DownloadBlock(c) {
      const input = bodyOf(c);
      // An upload token fails unnamed (live cov5-writes writes.r5-blocks-token-wrong-mode.download).
      if (liveSession(String(input.FileContinuationToken ?? ''))?.mode === 'blocks')
        throw invalid(UNEXPECTED, UNDECRYPTED_INNER);
      const session = sessionOf(input.FileContinuationToken, 'download');
      // An annotation or attachment download carries its base64 bytes or provider key in the session (see initBlocksDownload).
      const entry = session.data != null || session.key ? session : filesRead(store)[session.fileId];
      if (!entry) throw missing(`File ${session.fileId} does not exist.`);
      const mapping = store.resolveMapping(session.entity);
      authorize(c, mapping, 'read', recordOf(store, mapping, session.id));
      authorizeSession(c, session, 'read');
      // Offset and BlockLength convert to Int64 as .NET does, half to even (live cov2-writes
      // writes.blocks-download-zero-length.fraction read from 2 for 1.5).
      const offset = toInt64(input.Offset ?? 0);
      const length = toInt64(input.BlockLength ?? 0);
      if (!Number.isInteger(offset) || !Number.isInteger(length)) {
        throw invalid('Offset must be a whole number and BlockLength one or more.');
      }
      // Native answers a negative Offset or a negative BlockLength with the whole file, whatever the other is (live cov8-writes
      // writes.r8-downloadblock-negative-offset and its .negative-length-mid step); a BlockLength of 0 reads to the end (live
      // writes.blocks-download-zero-length), an Offset past the end fails unnamed (its .past-end step).
      const size = storedSize(entry);
      if (offset >= size && size > 0) throw invalid(UNEXPECTED, UNDECRYPTED_INNER);
      let block;
      if (offset >= size) block = Buffer.alloc(0);
      else {
        const end = length === 0 ? size : Math.min(offset + length, size);
        const range = offset < 0 || length < 0 ? undefined : { start: offset, end: end - 1 };
        block = await readStoredBytes(api, entry, range);
      }
      return reply(c, 'DownloadBlock', { Data: block.toString('base64') });
    },

    async DeleteFile(c) {
      const input = bodyOf(c);
      const key = guidKey(input.FileId);
      const entry = key && Object.hasOwn(filesRead(store), key) ? filesRead(store)[key] : null;
      if (!entry) throw missingFile(input.FileId);
      if (entry.entity == null) {
        if (entry.creator !== c.user?.systemuserid) throw missingFile(input.FileId);
        await writeFiles((released) => {
          delete filesOf(store)[key];
          released.push(fileKey(key));
        });
        return { status: 204 };
      }
      const mapping = store.resolveMapping(entry.entity);
      authorize(c, mapping, 'update', recordOf(store, mapping, entry.recordId));
      authorizeColumn(c, mapping, entry.column, 'update', entry.recordId);
      const found = fileColumn(mapping, entry.column);
      await writeFiles((released) => {
        const row = recordOf(store, mapping, entry.recordId);
        if (guidKey(row[entry.column]) === key) {
          release(store, mapping, row, { column: entry.column, kind: found?.kind }, released);
          api.records.touchInternal(c, mapping.logicalName, row);
        }
        delete filesOf(store)[key];
        released.push(fileKey(key));
      });
      return { status: 204 };
    },
  };

  // The records layer hands the stream hook no raw body, so a binary PATCH to a file column stored nothing, and it refuses
  // size= on $value before any hook runs. The extension route sees the raw body and the query; other verbs fall through.
  api.addRoute(
    (pathname) => {
      const route = parseDataverseRoute(pathname);
      if (route?.kind !== 'property' && route?.kind !== 'value') return false;
      const mapping = mappingOfSet(store, route.set);
      return Boolean(mapping && fileColumn(mapping, route.segment));
    },
    async (c) => {
      assertValueOptions(c);
      try {
        return withAnnotations(c, await stream(c)) ?? (await api.records.handle(c));
      } catch (error) {
        // A raw value whose row is not found by its key is refused like every other one (live open40 *.get.file).
        if (error instanceof DataError && error.status === 404 && c.method === 'GET' && c.route?.kind === 'value')
          error.details = { contentType: 'application/json', ...error.details };
        throw error;
      }
    },
  );
  recordHooks.add('stream', stream);
  recordHooks.add('beforeWrite', beforeWrite);
  recordHooks.add('mainOperation', keepFiles);
  recordHooks.add('afterWrite', afterWrite);
  recordHooks.add('project', project);
  recordHooks.add('fetchedImages', projectFetchedImages);
  recordHooks.add('sameImage', restampImage);
  for (const [name, handle] of Object.entries(actions)) {
    registry.register({
      name,
      kind: 'action',
      binding: 'unbound',
      handle,
      csdl: CSDL[name],
      ...(name === 'InitializeTemporaryFileBlocksUpload'
        ? {
            signature: {
              params: [
                ['FileSize', 'Edm.Int32'],
                ['FileName', 'Edm.String'],
              ],
              response: [
                ['FileContinuationToken', 'Edm.String'],
                ['RecordId', 'Edm.Guid'],
              ],
            },
          }
        : {}),
    });
  }

  // The returned URL permits anonymous download for one hour. It grants access
  // only to the signed file id; the API request that mints it still authorizes the table and record.
  async function providerSasFor(c, storedKey) {
    const url = await providerOf(storedKey).sas(storedKey, { permission: 'r', expiresOn: clock() + 3600_000 }); // NOSONAR: no behaviour-preserving alternative
    return /^https?:/i.test(url) ? url : `${c.origin}${url}`;
  }

  function noteSasResponse(c, row, mapping) {
    const key = `inline:${uuid()}`;
    const bytes = row[mapping.logicalName === 'annotation' ? 'documentbody' : 'body'];
    const blobKey = bytes == null ? blobKeyOf(mapping.logicalName, row) : null;
    if (blobKey)
      return (async () => {
        const size = (await providerOf(blobKey).head(blobKey))?.size ?? 0;
        return reply(c, 'GetFileSasUrl', {
          Result: {
            FileName: row.filename ?? '',
            FileSizeInBytes: size,
            MimeType: row.mimetype ?? 'application/octet-stream',
            SasUrl: await providerSasFor(c, blobKey),
          },
        });
      })();
    if (bytes == null) throw missing('No file attachment found.');
    purge();
    reserve(null, String(bytes).length);
    const entry = {
      name: row.filename ?? '',
      mimeType: row.mimetype ?? 'application/octet-stream',
      data: bytes,
      size: Buffer.from(String(bytes), 'base64').length,
    };
    sasInline.set(key, { ...entry, expiresAt: clock() + 3600_000 }); // NOSONAR: no behaviour-preserving alternative
    return reply(c, 'GetFileSasUrl', {
      Result: {
        FileName: entry.name,
        FileSizeInBytes: entry.size,
        MimeType: entry.mimeType,
        SasUrl: sasUrl(c, key, 'r'),
      },
    });
  }

  function columnSasResponse(c, input, row, mapping) {
    const found = fileColumn(mapping, input.FileAttributeName);
    if (!found) throw invalid('FileAttributeName is not a file or image column.');
    authorizeColumn(c, mapping, found.column, 'read', row[mapping.idColumn]);
    if (found.kind === 'image' && found.def?.canStoreFullImage !== true)
      throw invalid('GetFileSasUrl only works for image columns that store full images.');
    const key = row[found.column];
    const entry = heldFile(store, mapping, row, found.column);
    if (!entry) throw missing('No file attachment found.');
    if (entry.data == null && entry.key)
      return providerSasFor(c, entry.key).then((SasUrl) =>
        reply(c, 'GetFileSasUrl', {
          Result: { FileName: entry.name, FileSizeInBytes: entry.size, MimeType: entry.mimeType, SasUrl },
        }),
      );
    return reply(c, 'GetFileSasUrl', {
      Result: {
        FileName: entry.name,
        FileSizeInBytes: entry.size,
        MimeType: entry.mimeType,
        SasUrl: sasUrl(c, key, 'r'),
      },
    });
  }

  registry.register({
    name: 'GetFileSasUrl',
    kind: 'function',
    binding: 'unbound',
    csdl: `<ComplexType Name="FileSasUrlResponse"><Property Name="FileName" Type="Edm.String" /><Property Name="FileSizeInBytes" Type="Edm.Int64" /><Property Name="MimeType" Type="Edm.String" /><Property Name="SasUrl" Type="Edm.String" /></ComplexType><ComplexType Name="GetFileSasUrlResponse"><Property Name="Result" Type="mscrm.FileSasUrlResponse" /></ComplexType><Function Name="GetFileSasUrl"><Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" /><Parameter Name="FileAttributeName" Type="Edm.String" Nullable="false" /><Parameter Name="DataSource" Type="Edm.String" /><ReturnType Type="mscrm.GetFileSasUrlResponse" Nullable="false" /></Function>`,
    handle: (c) => {
      const input = { ...bodyOf(c), ...c.params },
        { mapping, id } = targetOf(store, input.Target);
      const source = String(input.DataSource ?? 'default').toLowerCase();
      if (!['default', 'bin', 'retained'].includes(source))
        throw invalid('DataSource must be default, bin or retained.');
      // A column the table does not have is refused before the row is read (live operations-functions GetFileSasUrl.absent).
      const name = input.FileAttributeName;
      if (name && !NOTE_TABLES.has(mapping.logicalName) && !columnsOf(mapping)[name])
        throw invalid(
          `Unable to retrieve attribute '${name}' for entity '${mapping.logicalName}'. Please provide a valid attribute name.`,
          '0x80040530',
        );
      const row =
        source === 'default'
          ? recordOf(store, mapping, id)
          : (store.datasourceRows?.(source, mapping.logicalName, c.identity) ?? []).find((row) =>
              sameGuid(row[mapping.idColumn], id),
            );
      if (!row) throw missing(`${mapping.logicalName} With Id = ${id} Does Not Exist`);
      authorize(c, mapping, 'read', row);
      if (NOTE_TABLES.has(mapping.logicalName)) {
        if (input.FileAttributeName !== '') throw invalid('FileAttributeName must be empty for notes and attachments.');
        return noteSasResponse(c, row, mapping);
      }
      return columnSasResponse(c, input, row, mapping);
    },
  });
  // Native CSDL declares Result: InitializeUploadUsingSasResponse. The local upload URL streams one block; callers
  // finish with CommitFileBlocksUpload.
  registry.register({
    name: 'GetFileSasUrlForUpload',
    kind: 'function',
    binding: 'unbound',
    csdl: `<ComplexType Name="InitializeUploadUsingSasResponse"><Property Name="SasUrl" Type="Edm.String" /><Property Name="FileContinuationToken" Type="Edm.String" /></ComplexType><ComplexType Name="GetFileSasUrlForUploadResponse"><Property Name="Result" Type="mscrm.InitializeUploadUsingSasResponse" /></ComplexType><Function Name="GetFileSasUrlForUpload"><Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" /><Parameter Name="FileAttributeName" Type="Edm.String" Nullable="false" /><Parameter Name="FileName" Type="Edm.String" Nullable="false" /><ReturnType Type="mscrm.GetFileSasUrlForUploadResponse" Nullable="false" /></Function>`,
    handle: async (c) => {
      const input = { ...bodyOf(c), ...c.params };
      // A column the table does not have is named as the platform's attribute lookup names it (live operations-functions
      // GetFileSasUrlForUpload.absent).
      const { mapping } = targetOf(store, input.Target);
      const name = input.FileAttributeName;
      if (name && !columnsOf(mapping)[name])
        throw new DataError(
          `'${mapping.logicalName}' entity doesn't contain attribute with Name = '${name}' and NameMapping = 'Platform' (look up attribute by name is case-sensitive).`,
          400,
          'InvalidFetchXml',
          { innerCode: '0x80041103', entity: mapping.logicalName, attribute: name, unannotated: true },
        );
      const result = await actions.InitializeFileBlocksUpload({ ...c, body: input });
      const token = result.body.FileContinuationToken;
      return reply(c, 'GetFileSasUrlForUpload', {
        Result: { SasUrl: sasUrl(c, `upload:${token}`, 'w'), FileContinuationToken: token },
      });
    },
  });
  api.addRoute(
    (pathname) => pathname.startsWith('/_sas/files/'),
    async (c) => {
      const url = c.url,
        expiry = url.searchParams.get('se'),
        permission = url.searchParams.get('sp'),
        signature = url.searchParams.get('sig') ?? '';
      let key;
      try {
        key = decodeURIComponent(url.pathname.slice('/_sas/files/'.length));
      } catch {
        key = '';
      }
      const expected = sasSignature(key, expiry, permission),
        bytes = Buffer.from(signature);
      const failure = () => ({
        status: 403,
        body: { error: { code: 'AuthenticationFailed', message: 'Signature not valid or expired.' } },
      });
      if (
        !expiry ||
        !Number.isFinite(Date.parse(expiry)) ||
        clock() >= Date.parse(expiry) ||
        bytes.length !== Buffer.byteLength(expected) ||
        !timingSafeEqual(bytes, Buffer.from(expected))
      )
        return failure();
      if (permission === 'w' && c.method === 'PUT' && key.startsWith('upload:')) {
        // The URL is the caller's capability: its bytes are refused once the minting caller loses the field permission.
        const session = sessionOf(key.slice(7), 'blocks');
        authorizeSession({ user: session.grantee }, session, 'update');
        const blockId = Buffer.from('sas').toString('base64');
        let received = 0;
        // Anonymous routes run before the authenticated body's reader. Verify the capability first, then enforce
        // the same column size limit while streaming; a large request never materializes an unbounded buffer.
        async function* checked() {
          for await (const chunk of c.bodyBuffer != null ? [c.bodyBuffer] : (c.req ?? [])) {
            const bytes = Buffer.from(chunk);
            received += bytes.length;
            assertSessionSize(session, received);
            reserve(session, received);
            yield bytes;
          }
        }
        let block = null;
        // A routed session streams the body straight into the provider's staged block.
        if (routed(session.key)) await providerOf(session.key).put(session.key, checked(), { blockId });
        else {
          const chunks = [];
          for await (const bytes of checked()) chunks.push(bytes);
          block = Buffer.concat(chunks);
        }
        assertSessionSize(session, received);
        session.blocks.clear();
        forgetJoined(session);
        session.blocks.set(blockId, block ?? received);
        session.bytes = received;
        session.blockLength = 3;
        return { status: 201 };
      }
      if (permission !== 'r' || c.method !== 'GET' || key.startsWith('upload:')) return failure();
      purge();
      const entry = filesRead(store)[key] ?? sasInline.get(key);
      if (entry?.data == null)
        return { status: 404, body: { error: { code: 'NotFound', message: 'File not found.' } } };
      return { status: 200, body: Buffer.from(entry.data, 'base64'), headers: sasHeaders(entry.mimeType, entry.name) };
    },
    { anonymous: true },
  );
  // Provider SAS URLs (storage-local-disk.mjs answers /_sas/storage/<id>/<key>): the provider verifies the signature, the
  // name and type come from the file entry or the note row that still holds the key, so a released key answers 404.
  const denied = () => ({
    status: 403,
    body: { error: { code: 'AuthenticationFailed', message: 'Signature not valid or expired.' } },
  });
  api.addRoute(
    (pathname) => pathname.startsWith('/_sas/storage/'),
    async (c) => {
      const routes = storage();
      if (!routes || c.method !== 'GET') return denied();
      for (const provider of new Set([routes.files, routes.annotations])) {
        let key;
        try {
          ({ key } = await provider.verifySas(c.url.href, { permission: 'r' }));
        } catch {
          continue;
        }
        const meta = describeKey(key);
        if (!meta) return { status: 404, body: { error: { code: 'NotFound', message: 'File not found.' } } };
        return {
          status: 200,
          body: await readStoredBytes(api, { key }),
          headers: sasHeaders(meta.mimeType, meta.name),
        };
      }
      return denied();
    },
    { anonymous: true },
  );
  // { name, mimeType } of the file entry or note/attachment row holding a provider key; null when nothing holds it.
  function describeKey(key) {
    if (key.startsWith('files/')) {
      const entry = filesRead(store)[key.slice(6)];
      return entry?.key === key ? { name: entry.name, mimeType: entry.mimeType } : null;
    }
    for (const logical of Object.keys(ATTACHMENT_COLUMNS)) {
      const row = (store.state.tables[logical] ?? []).find((r) => blobKeyOf(logical, r) === key);
      if (row) return { name: row.filename, mimeType: row.mimetype };
    }
    return null;
  }
}

const sasHeaders = (mimeType, name) => ({
  'Content-Type': mimeType ?? 'application/octet-stream',
  'Content-Disposition': contentDisposition('attachment', name ?? 'download'),
});

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
export function describe() {
  return {
    name: 'dataverse-files',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    reason:
      'File and image columns: single and chunked uploads, ranged downloads and the block messages against the store or storage route; upload sessions are in memory.',
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}
