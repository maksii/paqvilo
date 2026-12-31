// The Power Pages Azure Blob Storage file Web API (Learn: power-pages/configure/webapi-azure-blob):
//   POST   /_api/file/InitializeUpload/<table>(<id>)/blob             create the note and answer its id (the upload token)
//   PUT    /_api/file/UploadBlock/blob?offset=&fileSize=&chunkSize=&token=   stage one chunk of that upload
//   GET    /_api/file/download/annotation(<id>)/blob/$value           a redirect to a short-lived read URL, or the bytes
//   GET    /_api/file/sas/<container>/<annotationid>/<name>?se=&sp=r&sr=b&rscd=&rsct=&sig=   that read URL (Mirage-own)
//   DELETE /_api/file/delete/annotation(<id>)/blob/$value             delete the note and its file
//
// Documented (Learn): the Site/FileManagement/* settings, the FU000xx status, code and message table, the request shapes of
// the sample page (x-ms-file-name and x-ms-file-size headers, the query parameters, the __RequestVerificationToken header on
// writes), the table permissions of the walk-through (record: Read, Append to; note: Read, Write, Create, Append), the
// `.azure.txt` note file name the sample lists and strips, "These APIs will perform multiple updates on the note
// (Annotation) entity as files are uploaded in chunks", the 10 GB file limit, and that the token InitializeUpload answers
// addresses the note (the sample links annotation(<token>) for download and delete).
// Recorded on a site with its storage configured (2026-12-24, two runs a cell unless a comment says otherwise): there is no
// upload session, the token is the note's id. UploadBlock takes the id of a finished upload and of a plain note too, and
// turns it into the file note of x-ms-file-name. Mirage does so only for a visitor with the recorded permissions
// (recordedVisitor); any other goes on with an upload of its own and gets FU00010 for the rest. Without chunkSize it is the platform's
// 500 page. InitializeUpload leaves the note's body empty and marks it *WEB*; download and delete admit a note by that
// mark and its .azure.txt name. The refusals of RECORDED_REFUSALS answer { ErrorCode, Message }.
// Inferred (no published detail): the provider key, the MIME type taken from the file name's extension, 200 with the token
// as a JSON string, chunks placed by offset in any order with the file committed once every chunk arrived. While chunks of
// a file are staged the upload belongs to the visitor session and identity that sent them and to its name and size
// (Mirage-own). The bytes live on storage route portalCloudAttachments under <container>/<annotationid>/<file name>.
// Downloads follow the documented Site/FileManagement/DownloadViaSASUri (default true): download answers 302 to a read URL
// that expires after DownloadSASUriExpiryTimeSpan (default 00:10:00). The Azure blob host is a local stand-in on the portal
// origin, /_api/file/sas/<blob path>, with Azure's service SAS query names (se, sp, sr, rscd, rsct, sig) and Get Blob
// answers (200, 206 for a byte range, Accept-Ranges, ETag, the XML error body AuthenticationFailed 403, BlobNotFound 404,
// InvalidRange 416). Unlike an Azure SAS, its signature also binds the URL to the visitor session and identity that asked
// for it, so a copied link is refused in another browser; the redirect status and that binding are Mirage-own. With
// DownloadViaSASUri false the portal streams the file itself, reading the blob DownloadChunkSizeInKB (default 4096) at a time.
// Mirage-own refusals (block geometry, the upload bound) use the
// portal error envelope { error: { code, message } } with the code also in X-Sim-Error-Code; token and method failures
// answer the portal Web API's own errors (webapi-handler.mjs). See mirage/docs/storage-providers.md "Azure file Web API".
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { DataError } from './data-error.mjs';
import { mimeOfName } from './dataverse-files.mjs';
import { GUID_PATTERN } from './dataverse-values.mjs';
import { portalRecordWrites } from './portal-record-writes.mjs';
import { readRawBody } from './http-body.mjs';
import { platformErrorDocument } from './page-error-presentation.mjs';
import { grantsOfEvery, parentGrant } from './permissions.mjs';
import { siteSetting } from './redirects.mjs';
import { releaseBody } from './storage-provider.mjs';
import { validBlobContainer } from './storage-settings.mjs';
import { BLOB_LINK_HEADER_REFUSED, blobLinkHeader, contentDisposition, siteHeaders } from './response-headers.mjs';
import { assertAntiForgeryToken, correlationHeaders, webApiErrorResponse } from './webapi-handler.mjs';
import { observedValue } from './observed-settings.mjs';
import { clockFunction, systemClock } from './runtime-clock.mjs';

const MB = 1024 * 1024;
// Learn: "Chunk size is greater than 100 mb" (FU00013),
// "Azure File size of up to 10 GB is supported", MaxFileSize default 1048576 KB.
const MAX_CHUNK = 100 * MB;
const MAX_FILE = 10 * 1024 * MB;
const DEFAULT_MAX_KB = 1048576;
// Azure block blobs hold at most 50,000 committed blocks.
const MAX_BLOCKS = 50_000;
// Mirage-own bounds of the process-local upload list (as the staged note uploads in server.mjs).
const MAX_UPLOADS = 50;
const UPLOAD_IDLE_MS = 3_600_000;
const INIT_BODY_LIMIT = 64 * 1024;
// Learn: DownloadSASUriExpiryTimeSpan default 00:10:00, DownloadChunkSizeInKB default 4096.
const SAS_DEFAULT_MS = 10 * 60_000;
const SAS_MAX_MS = 7 * 86_400_000;
const DEFAULT_DOWNLOAD_CHUNK_KB = 4096;

const FU = Object.freeze({
  FU00001: [400, "File content isn't specified"],
  FU00002: [404, "Record isn't found"],
  FU00003: [403, "You don't have permissions to perform this operation"],
  FU00004: [400, "File extension isn't supported."],
  FU00005: [400, "File mimetype isn't supported"],
  FU00006: [400, 'File size is greater than {0}MB'],
  FU00007: [400, 'Azure configurations are incorrect'],
  FU00008: [400, 'Header x-ms-file-name is missing in the request'],
  // Hosted session F2 (fileapi runs a and b): the code is FU0009 (four digits, not Learn's FU00009) with this message.
  // Only the download route was captured; the other routes are assumed to answer the same.
  FU0009: [501, 'Azure webapi is not enabled for use'],
  // The four-digit code of an unknown note or upload token on the block, download and delete routes: with the storage
  // account settings missing (dec17-portal r9-spare-azure-ab-1797673826655 enabled.a and enabled.b) and with them set
  // (2026-12-24, runs a and b).
  FU0002: [404, 'Record is not found'],
  // The same runs: the three routes for a note that belongs to no record, under a Parent permission.
  FU0003: [403, "You don't have permissions to perform this operation"],
  FU00010: [400, 'Requested file is not available for {0}'],
  FU00012: [404, "File doesn't exist"],
  FU00013: [400, 'Chunk size is greater than 100mb'],
  FU00014: [400, 'File size not provided'],
  FU00015: [400, 'File extension is not supported'],
  FU00016: [400, 'File mimetype is not supported'],
  FU00018: [403, "Microsoft Entra application doesn't have permissions to perform this operation"],
  FU00021: [400, 'File mime type or extension is not supported'],
  FU00022: [400, 'Azure configurations are incorrect'],
});
// The refusals recorded with their body, { ErrorCode, Message }, and the page cache headers.
const RECORDED_REFUSALS = new Set(['FU0009', 'FU0002', 'FU0003', 'FU00010', 'FU00012', 'FU00021']);

const fu = (code, argument) => {
  const [status, template] = FU[code];
  return new DataError(template.replace('{0}', String(argument ?? '')), status, code, { fileApi: true });
};
// A Mirage-own refusal: no documented code covers it.
const own = (code, message, status = 400) => new DataError(message, status, code, { fileApi: true, mirageOwn: true });

const AZURE_SUFFIX = '.azure.txt';
// The note text of a new upload. Download and delete serve a note only with this mark, whatever its name (2026-12-24, runs
// d and g). Another KnowledgeManagement/NotesFilter value is not recorded.
const WEB_MARK = '*WEB*';
// The note's own type, whatever the file (2026-12-24, runs c and g).
const NOTE_TYPE = 'application/octet-stream';
const ACCOUNT = /^[a-z0-9]{3,24}$/;

const ROUTES = [
  {
    kind: 'initialize',
    method: 'POST',
    pattern: /^\/_api\/file\/InitializeUpload\/([a-z_]\w*)\(([^()/]*)\)\/blob$/i,
  },
  { kind: 'upload', method: 'PUT', pattern: /^\/_api\/file\/UploadBlock\/blob$/i },
  { kind: 'download', method: 'GET', pattern: /^\/_api\/file\/download\/([a-z_]\w*)\(([^()/]*)\)\/blob\/\$value$/i },
  { kind: 'delete', method: 'DELETE', pattern: /^\/_api\/file\/delete\/([a-z_]\w*)\(([^()/]*)\)\/blob\/\$value$/i },
  // The local read URL of a blob: <container>/<annotationid>/<name> as keyName() writes it (lower case, no escapes).
  { kind: 'sas', method: 'GET', pattern: /^\/_api\/file\/sas\/([a-z0-9-]{3,63}\/[0-9a-f-]{36}\/[a-z0-9_.-]{1,200})$/ },
];

function fileApiRoute(pathname) {
  let path;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  for (const route of ROUTES) {
    const match = route.pattern.exec(path);
    if (match) return { kind: route.kind, method: route.method, table: match[1] ?? null, key: match[2] ?? null };
  }
  return null;
}

// Upload sessions per store (one runtime): annotation id -> session. Process-local, as the staged note uploads are.
const uploadLists = new WeakMap();
const uploadsOf = (store) => {
  let list = uploadLists.get(store);
  if (!list) {
    list = new Map();
    uploadLists.set(store, list);
  }
  return list;
};

const apiHeaders = (portal) => ({
  'x-content-type-options': 'nosniff',
  ...siteHeaders(portal ?? {}),
  'cache-control': 'no-cache',
  pragma: 'no-cache',
  expires: '-1',
});
const text = (value) => String(value ?? '').trim();
const settingTrue = (portal, name) => text(siteSetting(portal, name)).toLowerCase() === 'true';
const now = (deps) => Number(deps.store.clock?.now?.() ?? Date.now());
const guid = (value) => {
  const id = text(value).replace(/^\{(.*)\}$/, '$1');
  return GUID_PATTERN.test(id) ? id.toLowerCase() : null;
};
const integer = (value) => (/^\d{1,15}$/.test(text(value)) ? Number(text(value)) : null);

/**
 * Handle one Azure file Web API request; false when the path is not one of its routes.
 * deps: { store, portal, identity, csrf, owner({ start }), attachmentBody(logical, row), storage(), change(fn), json,
 * recordDiagnostic }. owner({ start: true }) may start a visitor session (setting its cookie on the response).
 */
export async function handlePortalFileApi(req, res, url, deps) {
  const route = fileApiRoute(url.pathname);
  if (!route) return false;
  try {
    await sweep(deps);
    if (!settingTrue(deps.portal, 'Site/FileManagement/EnableWebAPI')) {
      // While the API is off, InitializeUpload answers the platform's generic 500 error document (dec17-portal
      // azure-file-initialize-disabled, four demo runs); the block, download and delete routes answer FU0009.
      if (route.kind === 'initialize') return disabledInitialize(req, res, deps);
      throw fu('FU0009');
    }
    // The read URL also answers HEAD, as Azure Get Blob Properties does.
    const headRead = route.kind === 'sas' && req.method === 'HEAD';
    if (req.method !== route.method && !headRead)
      throw new DataError(
        `The HTTP method '${req.method}' is not allowed for this file API route.`,
        405,
        'MethodNotAllowed',
      );
    if (route.method !== 'GET') assertRequestToken(req, deps.csrf, deps.tokenRefusal);
    if (!storageConfigured(deps.portal)) return await unconfiguredRoute(route, req, res, url, deps);
    await answerRoute(route, req, res, url, deps, headRead);
  } catch (error) {
    if (res.headersSent) {
      // A download the client left, or a failure after its headers: end the response without another answer.
      res.destroy();
      return true;
    }
    respondError(error, req, url, res, deps);
  }
  return true;
}

async function answerRoute(route, req, res, url, deps, headRead) {
  if (route.kind === 'initialize') await initializeUpload(route, req, res, deps);
  else if (route.kind === 'upload') await uploadBlock(req, res, url, deps);
  else if (route.kind === 'download') await download(route, res, deps);
  else if (route.kind === 'sas') await blobRead(route.table, req, res, url, deps, { head: headRead });
  else await remove(route, res, deps);
}

const storageConfigured = (portal) =>
  Boolean(
    text(siteSetting(portal, 'Site/FileManagement/BlobStorageAccountName')) &&
    text(siteSetting(portal, 'Site/FileManagement/BlobStorageContainerName')),
  );

// The API on without its storage account settings (dec17-portal r9-spare-azure-ab-1797673826655 enabled.a and enabled.b):
// InitializeUpload answers the platform's generic 500 error document as while the API is off, whatever its record, name or
// size; an upload block with an unknown token and a download or delete of an unknown note answer 404 FU0002. A known
// token or note keeps the documented FU00022 (not recorded).
async function unconfiguredRoute(route, req, res, url, deps) {
  if (route.kind === 'initialize') return disabledInitialize(req, res, deps);
  if (route.kind === 'upload') {
    const token = guid(url.searchParams.get('token'));
    if (!token || !uploadsOf(deps.store).has(token)) throw fu('FU0002');
  } else if (route.kind === 'download' || route.kind === 'delete') {
    const id = route.table?.toLowerCase() === 'annotation' ? guid(route.key) : null;
    if (!id || !(await readRow(deps, 'annotation', id))) throw fu('FU0002');
  }
  throw fu('FU00022');
}

// The error document and the refusals below carry the gateway's request id and Server-Timing, the response code alone
// for a write and with the correlation id for a GET, as the portal Web API's own answers (dec17-portal
// azure-file-initialize-disabled, demo runs a and b, and r9-spare-azure-ab-1797673826655 enabled.a and .b); the document
// also the platform default policy with a fresh nonce.
function disabledInitialize(req, res, deps) {
  sendPlatformError(req, res, deps);
  return true;
}

/**
 * The platform's error page (500), also for the services of native-services.mjs. Of a refused Delete or Deactivate and of
 * an iCalendar address the status, the content type and the page are recorded (2026-12-24, two runs), and they agree with
 * the recording above; the other headers are read there only.
 */
export function sendPlatformError(req, res, { portal, store }) {
  res.writeHead(500, {
    ...siteHeaders(portal ?? {}, { freshNonce: true }),
    ...correlationHeaders(500, { method: req.method }),
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache, no-store, must-revalidate',
    pragma: 'no-cache',
    expires: '-1',
  });
  res.end(platformErrorDocument(clockFunction(store?.clock ?? systemClock)()));
}

// The portal Web API's anti-forgery rule (webapi-handler.mjs assertAntiForgeryToken).
function assertRequestToken(req, expected, refusal) {
  assertAntiForgeryToken(req.headers.__requestverificationtoken, expected, refusal);
}

function respondError(cause, req, url, res, deps) {
  if (cause?.details?.blob) return blobError(res, cause, { head: req.method === 'HEAD', at: now(deps) });
  const headers = apiHeaders(deps.portal);
  if (cause?.code === 'PermissionDenied') {
    permissionDiagnostic(deps, url, cause);
    cause = fu(cause.details?.unattached ? 'FU0003' : 'FU00003');
  } else if (cause?.name === 'ProviderError') cause = providerFailure(cause, deps);
  if (RECORDED_REFUSALS.has(cause?.code))
    return deps.json(
      res,
      cause.status,
      { ErrorCode: cause.code, Message: cause.message },
      {
        ...siteHeaders(deps.portal ?? {}),
        ...correlationHeaders(cause.status, { method: req.method }),
        'cache-control': 'no-cache, no-store, must-revalidate',
        pragma: 'no-cache',
        expires: '-1',
      },
    );
  if (cause?.details?.fileApi) {
    const body = { error: { code: cause.code, message: cause.message } };
    return deps.json(
      res,
      cause.status,
      body,
      cause.details.mirageOwn ? { ...headers, 'X-Sim-Error-Code': cause.code } : headers,
    );
  }
  const response = webApiErrorResponse(cause, {
    antiForgery: deps.portal?.observed?.webApiAntiForgery,
    errorMethod: req.method,
  });
  return deps.json(res, response.status, response.body, { ...headers, ...response.headers });
}

// An unauthorized provider is the Entra application without storage permissions (FU00018); a missing or unready provider
// is an incorrect Azure configuration (FU00007). Other provider failures stay the portal's unexpected error.
function providerFailure(cause, deps) {
  deps.recordDiagnostic?.({
    code: cause.diagnostic ?? 'FILE_API_STORAGE_FAILED',
    severity: 'error',
    message: `Azure file Web API storage failed: ${cause.message}`,
  });
  if (cause.code === 'Unauthorized') return fu('FU00018');
  if (['Unsupported', 'Unavailable'].includes(cause.code)) return fu('FU00007');
  return cause;
}

function permissionDiagnostic(deps, url, cause) {
  deps.recordDiagnostic?.({
    code: 'TABLE_PERMISSION_DENIED',
    severity: 'warning',
    operation: cause.details?.operation ?? null,
    table: cause.details?.table ?? null,
    path: url.pathname,
    message: cause.message,
  });
}

// Site/FileManagement/BlobStorageAccountName and BlobStorageContainerName are mandatory (FU00022 when absent); a name Azure
// would refuse, or no storage route portalCloudAttachments, is an incorrect configuration (FU00007).
function azureStorage(deps) {
  const account = text(siteSetting(deps.portal, 'Site/FileManagement/BlobStorageAccountName'));
  const container = text(siteSetting(deps.portal, 'Site/FileManagement/BlobStorageContainerName'));
  if (!account || !container) throw fu('FU00022');
  if (!ACCOUNT.test(account) || !validBlobContainer(container)) throw fu('FU00007');
  let storage = null,
    reason = 'route portalCloudAttachments has no provider';
  try {
    storage = deps.storage();
  } catch (error) {
    reason = error.message;
  }
  if (!storage) {
    deps.recordDiagnostic?.({
      code: 'PROVIDER_ROUTE_MISSING',
      severity: 'error',
      message: `The Azure file Web API cannot store files: ${reason}. Set providers.routes.portalCloudAttachments.`,
    });
    throw fu('FU00007');
  }
  return { container, storage };
}

// Expired uploads end before the request that finds them proceeds, so their staged chunks are gone when it answers.
async function sweep(deps) {
  const uploads = uploadsOf(deps.store),
    time = now(deps);
  const expired = [...uploads].filter(([, session]) => time - session.touched > UPLOAD_IDLE_MS);
  await Promise.all(expired.map(([id, session]) => dropUpload(deps, id, session)));
}

// Ends an upload once its chunk in flight settles: deleting the key discards its staged blocks (every provider's delete
// drops uncommitted blocks). A key that holds the note's finished file is left alone: the file stays, and its staged
// blocks go with the next upload or the delete. A failed discard is reported, never thrown.
async function dropUpload(deps, id, session, storage = session.storage) {
  const uploads = uploadsOf(deps.store);
  if (uploads.get(id) === session) uploads.delete(id);
  session.ended = true;
  await session.writing;
  if (!session.key || session.finished === session.key) return;
  try {
    await storage.delete(session.key);
  } catch (error) {
    if (error?.code !== 'NotFound')
      deps.recordDiagnostic?.({
        code: 'FILE_API_STAGED_DISCARD_FAILED',
        severity: 'warning',
        message: `The staged chunks of an ended Azure file upload could not be discarded: ${error.message}`,
      });
  }
}

// x-ms-file-name: the base name as sent, or percent-encoded with x-ms-file-name-encoding uri-component (a
// marker of Mirage). A control character, a dot name or a name over 255 UTF-16 code units is refused.
function fileName(headers) {
  const raw = headers['x-ms-file-name'];
  if (raw == null || text(raw) === '') throw fu('FU00008');
  let name = text(raw);
  if (headers['x-ms-file-name-encoding'] === 'uri-component')
    try {
      name = decodeURIComponent(name).trim();
    } catch {
      throw own('FileNameInvalid', 'The file name is not a valid percent-encoded value.');
    }
  // eslint-disable-next-line no-control-regex -- control characters in an untrusted header are refused
  if (/[\u0000-\u001f\u007f]/.test(name)) throw own('FileNameInvalid', 'The file name contains a control character.');
  const base = name.split(/[\\/]/).at(-1).trim();
  if (!base || base === '.' || base === '..' || base.length > 255)
    throw own('FileNameInvalid', 'The file name is not a valid base name.');
  return base;
}

const extensionOf = (name) => (name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : '');
const listSetting = (portal, name, separator) =>
  text(siteSetting(portal, name))
    .split(separator)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

// SupportedFileType (comma separated, ".jpeg,.jpg") and SupportedMimeType (";" separated) are mandatory.
function admitType(name, portal) {
  const extensions = listSetting(portal, 'Site/FileManagement/SupportedFileType', ',').map((item) =>
    item.startsWith('.') ? item : `.${item}`,
  );
  if (!extensions.length) throw fu('FU00015');
  const extension = extensionOf(name);
  if (!extension || !extensions.includes(extension)) throw fu('FU00004');
  const mimes = listSetting(portal, 'Site/FileManagement/SupportedMimeType', ';');
  if (!mimes.length) throw fu('FU00016');
  // The sample sends application/octet-stream, so the MIME type comes from the name (the file column map).
  const type = mimeOfName(name) ?? 'application/octet-stream';
  if (!mimes.includes(type)) throw fu('FU00005');
  return type;
}

// UploadBlock answers one code for both (2026-12-24, runs c and g: a finished upload's token with an .exe name).
function admitBlockType(name, portal) {
  try {
    return admitType(name, portal);
  } catch (error) {
    throw ['FU00004', 'FU00005'].includes(error?.code) ? fu('FU00021') : error;
  }
}

// MaxFileSize is in KB (default 1048576, 1 GB); the platform supports files up to 10 GB.
function assertMaxSize(size, portal) {
  const configured = integer(siteSetting(portal, 'Site/FileManagement/MaxFileSize'));
  const limit = Math.min((configured && configured > 0 ? configured : DEFAULT_MAX_KB) * 1024, MAX_FILE);
  if (size > limit) throw fu('FU00006', Number((limit / MB).toFixed(2)));
}

const allowed = (store, logical, operation, row, identity) => {
  try {
    return store.allowed(logical, operation, row, identity) === true;
  } catch {
    return false;
  }
};
const deny = (logical, operation) =>
  new DataError(`Table permission denies ${operation} on ${logical}`, 403, 'PermissionDenied', {
    operation,
    table: logical,
  });

async function readRow(deps, logical, id) {
  try {
    return (await deps.store.get(logical, id, deps.identity, { portalRequest: true })) ?? null;
  } catch (error) {
    if (error?.code === 'UnknownEntity') throw fu('FU00002');
    throw error;
  }
}

async function regardingRecord(route, deps) {
  let mapping;
  try {
    mapping = deps.store.resolveMapping(route.table);
  } catch {
    throw fu('FU00002');
  }
  // The route names the table by its logical name, as the Learn sample does (cr463_filetest).
  const id = guid(route.key);
  if (mapping.logicalName !== route.table.toLowerCase() || !id || mapping.logicalName === 'annotation')
    throw fu('FU00002');
  const record = await readRow(deps, mapping.logicalName, id);
  if (!record) throw fu('FU00002');
  if (!allowed(deps.store, mapping.logicalName, 'appendTo', record, deps.identity))
    throw deny(mapping.logicalName, 'appendTo');
  return { mapping, id, record };
}

// The note's lookup to the record, as form attachments write it (form-service.mjs).
function objectBinding(store, mapping, id) {
  const annotation = store.resolveMapping('annotation');
  const binding = Object.entries(annotation.relationships ?? {}).find(
    ([, relation]) =>
      relation.many === false && relation.from === 'objectid' && relation.entity === mapping.logicalName,
  );
  return binding
    ? { [`${binding[0]}@odata.bind`]: `/${mapping.entitySet}(${id})` }
    : { objectid: { id, logical_name: mapping.logicalName } };
}

// A note's record: its lookup, or a bare id beside objecttypecode. null for a note that belongs to none.
function noteRecord(note) {
  const id = guid(note.objectid?.id ?? note.objectid);
  const logical = note.objectid?.logical_name ?? note.objecttypecode?.value ?? note.objecttypecode;
  return id ? { id, logical: text(logical).toLowerCase() } : null;
}

const SYSTEM_READ = Object.freeze({ admin: true });
const unattached = () =>
  new DataError('The note belongs to no record, so no Parent permission reaches it', 403, 'PermissionDenied', {
    operation: 'read',
    table: 'annotation',
    unattached: true,
  });

// The permissions of the recorded visitor: a signed-in contact with every right on the notes in Parent scope, below a Global
// permission on the record's table. What a visitor with fewer rights, another scope or no sign-in gets is not recorded.
const NOTE_RIGHTS = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
const RECORD_RIGHTS = ['read', 'update', 'appendTo'];
function recordedVisitor({ store, identity }, table = null) {
  return grantsOfEvery(store, 'annotation', NOTE_RIGHTS, identity).some((grant) => {
    const parent = grant.scope === 'parent' ? parentGrant(store, grant) : null;
    if (!parent || (parent.scope ?? 'global') !== 'global' || (table && parent.entity !== table)) return false;
    return grantsOfEvery(store, parent.entity, RECORD_RIGHTS, identity).includes(parent);
  });
}

// The note that a token or a route key names, read as the visitor. The recorded visitor is told a note without a record
// from one it may not read; any other visitor is not.
async function fileNote(deps, key) {
  const id = guid(key);
  if (!id) throw fu('FU0002');
  let note;
  try {
    note = await readRow(deps, 'annotation', id);
  } catch (error) {
    if (error?.code !== 'PermissionDenied') throw error;
    if (!recordedVisitor(deps)) throw error;
    const stored = await deps.store.get('annotation', id, SYSTEM_READ, { skipPluginRead: true });
    throw stored && !noteRecord(stored) ? unattached() : error;
  }
  if (!note) throw fu('FU0002');
  return { id, note };
}

// The grants a chunk needs, asked for every chunk whatever the token's history (InitializeUpload's, less Create): Read,
// Append and Write on the note, Read and Append to on its record.
async function writableNote(deps, token) {
  const { note } = await fileNote(deps, token);
  for (const operation of ['append', 'update'])
    if (!allowed(deps.store, 'annotation', operation, note, deps.identity)) throw deny('annotation', operation);
  const { id, logical } = noteRecord(note) ?? {};
  if (!id) throw deny('annotation', 'append');
  const record = await readRow(deps, logical, id);
  if (!record || !allowed(deps.store, logical, 'appendTo', record, deps.identity)) throw deny(logical, 'appendTo');
  return note;
}

// What a note's body holds: nothing (empty), or a placeholder and the key of the file it names. The object belongs to this
// note, <container>/<annotationid>/<name>, so a crafted placeholder cannot name another file: its key is ''.
async function noteFile(deps, note, id) {
  let body, placeholder;
  try {
    body = await deps.attachmentBody('annotation', note);
    placeholder = body ? JSON.parse(Buffer.from(body, 'base64').toString('utf8')) : null;
  } catch {
    placeholder = null;
  }
  const url = typeof placeholder?.Url === 'string' ? placeholder.Url : '';
  return {
    // A document whose body this visitor may not read is not an empty note.
    empty: body !== undefined && !body && !note.isdocument,
    placeholder,
    key: url.split('/')[1] === id ? url : '',
  };
}

const placeholderBody = (session) =>
  Buffer.from(
    JSON.stringify({ Name: session.name, Type: session.type, Size: session.size, Url: session.key }),
  ).toString('base64');
const keyName = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 200) || 'file';
const write = (deps, work) =>
  deps.change(() => deps.store.transact(() => work(portalRecordWrites(deps.store)), { incremental: true }));

async function initializeUpload(route, req, res, deps) {
  const { container, storage } = azureStorage(deps);
  await readRawBody(req, {
    maximum: INIT_BODY_LIMIT,
    tooLarge: () => own('FileUploadInitializeBody', 'InitializeUpload carries no file content.', 413),
  });
  const name = fileName(req.headers);
  const sizeHeader = req.headers['x-ms-file-size'];
  if (sizeHeader == null || text(sizeHeader) === '') throw fu('FU00014');
  const size = integer(sizeHeader);
  if (size === null) throw fu('FU00014');
  if (size === 0) throw fu('FU00001');
  // Admission uses the configured extensions and MIME allowlist in both modes. The recorded portal
  // stored and served the accepted file as a binary attachment independently of that admission check.
  const admittedType = admitType(name, deps.portal);
  const hosted = observedValue(deps.portal?.observed, 'azureFileResponse') === 'hosted';
  const type = hosted ? NOTE_TYPE : admittedType;
  assertMaxSize(size, deps.portal);
  const { mapping, id: recordId } = await regardingRecord(route, deps);
  const identity = deps.identity;
  const annotationId = deps.store.ids.uuid();
  const candidate = {
    annotationid: annotationId,
    objectid: { id: recordId, logical_name: mapping.logicalName },
    objecttypecode: mapping.logicalName,
    filename: `${name}${AZURE_SUFFIX}`,
    mimetype: NOTE_TYPE,
    notetext: WEB_MARK,
  };
  // The walk-through's note grants: Create and Append to add it, Write for the updates each chunk makes.
  for (const operation of ['create', 'append', 'update'])
    if (!allowed(deps.store, 'annotation', operation, candidate, identity)) throw deny('annotation', operation);
  assertUploadRoom(deps);
  const session = newUpload(deps, storage);
  Object.assign(session, { name, size, type, key: `${container}/${annotationId}/${keyName(name)}` });
  const { objectid: _objectid, ...columns } = candidate; // NOSONAR: binding is excluded from the rest object
  await write(deps, (writes) =>
    writes.create('annotation', { ...columns, ...objectBinding(deps.store, mapping, recordId) }, identity),
  );
  uploadsOf(deps.store).set(annotationId, session);
  if (hosted) {
    res.writeHead(200, { ...apiHeaders(deps.portal), 'content-type': 'text/html; charset=utf-8' });
    res.end(annotationId);
    return;
  }
  return deps.json(res, 200, annotationId, apiHeaders(deps.portal));
}

function assertUploadRoom(deps) {
  if (uploadsOf(deps.store).size >= MAX_UPLOADS)
    throw own(
      'FileUploadLimit',
      `The local runtime has ${MAX_UPLOADS} unfinished Azure file uploads. Finish them or wait an hour for unused ones to expire.`,
      409,
    );
}

// The chunks of one file until it is committed. finished is the key of the note's earlier file, which the new one replaces;
// keepsNote says that the note holds content, so that it changes only with the last chunk.
const newUpload = (deps, storage) => ({
  owner: deps.owner({ start: true }),
  name: null,
  size: null,
  type: null,
  key: null,
  finished: null,
  keepsNote: false,
  storage,
  chunkSize: null,
  total: null,
  blocks: new Set(),
  writing: Promise.resolve(),
  touched: now(deps),
  ended: false,
});

// The unfinished upload behind a token. It is bound to the visitor session and identity that started it (Mirage-own).
function openUpload(deps, token) {
  const session = uploadsOf(deps.store).get(token);
  if (!session) return null;
  const owner = deps.owner({ start: false });
  if (!owner || session.owner !== owner) throw fu('FU00010', 'uploadblock');
  return session;
}

function startUpload(deps, token, storage) {
  assertUploadRoom(deps);
  const session = newUpload(deps, storage);
  uploadsOf(deps.store).set(token, session);
  return session;
}

// The file that a request names: x-ms-file-name and fileSize, checked as InitializeUpload checks them. They need not be the
// ones given there (2026-12-24, runs c and g; see assertSameUpload).
function sentFile(req, url, deps) {
  const name = fileName(req.headers);
  const size = integer(url.searchParams.get('fileSize'));
  if (size === null) throw fu('FU00014');
  if (size === 0) throw fu('FU00001');
  const admitted = admitBlockType(name, deps.portal);
  assertMaxSize(size, deps.portal);
  const type = observedValue(deps.portal?.observed, 'azureFileResponse') === 'hosted' ? NOTE_TYPE : admitted;
  return { name, size, type };
}

function blockGeometry(url, size) {
  const chunkSize = integer(url.searchParams.get('chunkSize'));
  if (!chunkSize) throw own('FileBlockSizeInvalid', 'chunkSize must be a positive whole number of bytes.');
  if (chunkSize > MAX_CHUNK) throw fu('FU00013');
  const total = Math.ceil(size / chunkSize);
  if (total > MAX_BLOCKS)
    throw own('FileBlockCountExceeded', `An upload has at most ${MAX_BLOCKS} chunks; use a larger chunkSize.`);
  const offset = integer(url.searchParams.get('offset'));
  if (offset === null || offset >= size || offset % chunkSize !== 0)
    throw own('FileBlockOffsetInvalid', 'offset must start a chunk inside the file (a multiple of chunkSize).');
  return { chunkSize, total, index: offset / chunkSize, length: Math.min(chunkSize, size - offset) };
}

// Once a chunk is staged, the others belong to the same file and have its chunk size. Before that, a chunk of the file that
// InitializeUpload named goes on; one that starts another file, or anew on the note, is for the recorded visitor only.
function assertSameUpload(deps, note, session, file, geometry) {
  const same = file.name === session?.name && file.size === session?.size;
  if (!same && (session?.blocks.size || !recordedVisitor(deps, noteRecord(note).logical)))
    throw fu('FU00010', 'uploadblock');
  if (session?.blocks.size && geometry.chunkSize !== session.chunkSize)
    throw own('FileBlockSizeInconsistent', 'Every chunk of an upload uses the chunkSize of its first chunk.');
}

async function uploadBlock(req, res, url, deps) {
  const { container, storage } = azureStorage(deps);
  // Checked before the token: an unknown one answers the same (2026-12-24, runs c and g).
  if (!text(url.searchParams.get('chunkSize'))) return sendPlatformError(req, res, deps);
  const token = guid(url.searchParams.get('token'));
  if (!token) throw fu('FU0002');
  const open = openUpload(deps, token);
  // One answer, whether the note exists or not: the others are recorded for the recorded visitor only.
  if (!open && !recordedVisitor(deps)) throw fu('FU00010', 'uploadblock');
  const note = await writableNote(deps, token);
  const file = sentFile(req, url, deps);
  file.key = `${container}/${token}/${keyName(file.name)}`;
  const geometry = blockGeometry(url, file.size);
  assertSameUpload(deps, note, open, file, geometry);
  const block = await readRawBody(req, {
    maximum: geometry.length,
    tooLarge: () => own('FileBlockLengthInvalid', `This chunk must hold exactly ${geometry.length} bytes.`),
  });
  if (!block.length) throw fu('FU00001');
  if (block.length !== geometry.length)
    throw own('FileBlockLengthInvalid', `This chunk must hold exactly ${geometry.length} bytes.`);
  const session = openUpload(deps, token) ?? startUpload(deps, token, storage);
  const step = session.writing.then(() => storeBlock(deps, token, session, { file, geometry, block }));
  session.writing = step.catch(() => {});
  try {
    await step;
  } catch (error) {
    // A refused chunk leaves the upload usable, but starts none; a failed write or provider operation ends it.
    const refused = error?.details?.fileApi || error?.code === 'PermissionDenied';
    if (!refused || (session !== open && !session.blocks.size)) await dropUpload(deps, token, session);
    throw error;
  }
  res.writeHead(204, apiHeaders(deps.portal));
  res.end();
}

// One chunk, after the earlier ones of its upload.
async function storeBlock(deps, token, session, { file, geometry, block }) {
  // Asked again after the body and earlier chunks: the note, the grants or the upload may be gone meanwhile.
  const note = await writableNote(deps, token);
  if (session.ended || uploadsOf(deps.store).get(token) !== session) throw fu('FU00010', 'uploadblock');
  assertSameUpload(deps, note, session, file, geometry);
  if (!session.blocks.size) await beginFile(deps, token, session, { note, file, geometry });
  session.touched = now(deps);
  const complete = new Set([...session.blocks, geometry.index]).size === session.total;
  // Learn: the API updates the note as chunks upload; the placeholder names the file, its bytes stay in Azure.
  if (complete || !session.keepsNote)
    await write(deps, (writes) =>
      writes.update(
        'annotation',
        token,
        {
          filename: `${session.name}${AZURE_SUFFIX}`,
          mimetype: NOTE_TYPE,
          documentbody: placeholderBody(session),
        },
        deps.identity,
      ),
    );
  // A repeated chunk replaces its staged block (Azure Put Block); the file is committed once, when every chunk arrived.
  await session.storage.put(session.key, block, { blockId: blockId(geometry.index) });
  session.blocks.add(geometry.index);
  if (complete) await commitFile(deps, token, session);
}

const blockId = (index) => String(index).padStart(6, '0');

// The first chunk decides the file, whatever InitializeUpload or an earlier upload named.
async function beginFile(deps, token, session, { note, file, geometry }) {
  const { empty, key } = await noteFile(deps, note, token);
  session.finished = key && (await session.storage.head(key)) ? key : null;
  // A plain note's own file or a finished one stays until the new file is complete (Mirage-own for several chunks).
  session.keepsNote = !empty && (!key || session.finished !== null);
  Object.assign(session, file, { chunkSize: geometry.chunkSize, total: geometry.total });
}

async function commitFile(deps, token, session) {
  const ids = Array.from({ length: session.total }, (_, index) => blockId(index));
  await session.storage.commit(session.key, ids, { contentType: session.type });
  // The file of the earlier name: the note no longer names it.
  if (session.finished && session.finished !== session.key)
    await deleteFile(deps, session.storage, session.finished, 'The note has a new file, but its earlier one');
  session.ended = true;
  const uploads = uploadsOf(deps.store);
  if (uploads.get(token) === session) uploads.delete(token);
}

async function deleteFile(deps, storage, key, what) {
  try {
    await storage.delete(key);
  } catch (error) {
    if (error?.code !== 'NotFound')
      deps.recordDiagnostic?.({
        code: 'FILE_API_BLOB_DELETE_FAILED',
        severity: 'warning',
        message: `${what} could not be removed: ${error.message}`,
      });
  }
}

// The note of a download or delete: a note of this API, by its name and its *WEB* mark, whose file is its own. A note
// without a file yet has no key.
async function azureNote(route, deps, operation) {
  if (route.table.toLowerCase() !== 'annotation') throw fu('FU0002');
  const { id, note } = await fileNote(deps, route.key);
  if (!text(note.filename).toLowerCase().endsWith(AZURE_SUFFIX)) throw fu('FU00010', operation);
  const { empty, placeholder, key } = await noteFile(deps, note, id);
  const marked = text(note.notetext).startsWith(WEB_MARK);
  if (key && !marked)
    deps.recordDiagnostic?.({
      code: 'FILE_API_NOTE_MARK_MISSING',
      severity: 'warning',
      note: id,
      message: `The note ${id} has a file of the Azure file Web API, but its note text does not start with ${WEB_MARK}, so download and delete answer FU00010. An earlier version of Mirage uploaded notes without this mark: put ${WEB_MARK} at the start of the note text, or upload the file again to a new note.`,
    });
  if (!marked || (!key && !empty)) throw fu('FU00010', operation);
  return { id, note, placeholder, key };
}

async function download(route, res, deps) {
  const { storage } = azureStorage(deps);
  const { placeholder, key } = await azureNote(route, deps, 'download');
  if (!key) throw fu('FU00012');
  const name = String(placeholder.Name ?? '').trim() || 'download';
  const type = String(placeholder.Type ?? '');
  if (text(siteSetting(deps.portal, 'Site/FileManagement/DownloadViaSASUri')).toLowerCase() !== 'false') {
    // A blob that is not there is the portal's FU00012, as for the streamed download; no read URL is minted.
    if (!(await storage.head(key))) throw fu('FU00012');
    res.writeHead(302, { ...apiHeaders(deps.portal), location: readUrl(deps, key, { name, type }) });
    res.end();
    return;
  }
  const chunk = downloadChunkBytes(deps);
  const disposition = contentDisposition('attachment', name);
  let object;
  try {
    object = await storage.get(key, { range: { start: 0, end: chunk - 1 } });
  } catch (error) {
    if (error?.code === 'NotFound') throw fu('FU00012');
    // An empty blob has no first range: read it whole.
    if (error?.code !== 'InvalidRange') throw error;
    object = await storage.get(key);
  }
  const headers = {
    ...apiHeaders(deps.portal),
    'content-type': type || object.contentType || 'application/octet-stream',
    'content-disposition': disposition,
    ...(Number.isSafeInteger(object.size) ? { 'content-length': String(object.size) } : {}),
  };
  await sendBlob(res, 200, headers, object, chunkedBlob(storage, key, object, chunk));
}

// pipeline honours backpressure and, when the client goes away, stops reading and releases the provider stream. A header
// that Node refuses, or a client that left before the first read, leaves the object's body unread.
async function sendBlob(res, status, headers, object, content = object.body) {
  try {
    res.writeHead(status, headers);
    await pipeline(content, res);
  } finally {
    releaseBody(object.body);
  }
}

// The blob in DownloadChunkSizeInKB reads; each later read must see the first one's ETag and size, so a blob replaced
// meanwhile ends the response instead of joining two versions.
async function* chunkedBlob(storage, key, first, chunk) {
  yield* first.body;
  const size = first.size;
  for (let start = (first.range?.end ?? size - 1) + 1; start < size; start += chunk) {
    const next = await storage.get(key, { range: { start, end: Math.min(start + chunk, size) - 1 } });
    if (next.etag !== first.etag || next.size !== size) {
      releaseBody(next.body);
      throw new Error('The blob changed during the download.');
    }
    yield* next.body;
  }
}

// Site/FileManagement/DownloadChunkSizeInKB (default 4096 KB, 4 MB); a value that is not a positive whole number of KB
// falls back to the default. At most 100 MB, the upload chunk bound.
function downloadChunkBytes(deps) {
  const raw = siteSetting(deps.portal, 'Site/FileManagement/DownloadChunkSizeInKB');
  const kb = integer(raw);
  if (kb && kb > 0) return Math.min(kb * 1024, MAX_CHUNK);
  if (text(raw))
    deps.recordDiagnostic?.({
      code: 'FILE_API_SETTING_INVALID',
      severity: 'warning',
      message: `Site/FileManagement/DownloadChunkSizeInKB "${text(raw)}" is not a positive whole number; the 4096 KB default applies.`,
    });
  return DEFAULT_DOWNLOAD_CHUNK_KB * 1024;
}

// ---- The local read URL (the SAS download)

// One signing key per runtime store: a restart invalidates every read URL it issued.
const signingKeys = new WeakMap();
const signingKey = (store) => {
  let key = signingKeys.get(store);
  if (!key) {
    key = randomBytes(32);
    signingKeys.set(store, key);
  }
  return key;
};
const signature = (deps, fields) =>
  createHmac('sha256', signingKey(deps.store)).update(fields.join('\n')).digest('base64url');
const BLOB_FIELDS = ['se', 'sp', 'sr', 'rscd', 'rsct'];
const TIME_SPAN = /^(?:(\d{1,7})\.)?(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,7}))?)?$/;

// A .NET TimeSpan ([d.]hh:mm[:ss[.fffffff]], or whole days) in milliseconds; null when it is not one.
function timeSpanMs(raw) {
  if (/^\d{1,7}$/.test(raw)) return Number(raw) * 86_400_000;
  const match = TIME_SPAN.exec(raw);
  if (!match) return null;
  const [, days = '0', hours, minutes, seconds = '0', fraction = '0'] = match;
  if (Number(hours) > 23 || Number(minutes) > 59 || Number(seconds) > 59) return null;
  return (
    ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60_000 +
    Number(seconds) * 1000 +
    Math.floor(Number(`0.${fraction}`) * 1000)
  );
}

// Site/FileManagement/DownloadSASUriExpiryTimeSpan, default 00:10:00. A value that is not a positive span falls back to the
// default; one longer than 7 days (the longest Azure user delegation SAS) is held at 7 days.
function sasLifetimeMs(deps) {
  const raw = text(siteSetting(deps.portal, 'Site/FileManagement/DownloadSASUriExpiryTimeSpan'));
  if (!raw) return SAS_DEFAULT_MS;
  const ms = timeSpanMs(raw);
  if (ms === null || ms <= 0) {
    deps.recordDiagnostic?.({
      code: 'FILE_API_SETTING_INVALID',
      severity: 'warning',
      message: `Site/FileManagement/DownloadSASUriExpiryTimeSpan "${raw}" is not a positive time span; the 00:10:00 default applies.`,
    });
    return SAS_DEFAULT_MS;
  }
  return Math.min(ms, SAS_MAX_MS);
}

// The redirect target: the blob path, Azure's service SAS names and a signature over them, the visitor and identity.
function readUrl(deps, key, { name, type }) {
  // A visitor without a session gets one here (its cookie rides on the redirect), so the URL is bound to this browser.
  const binding = deps.owner({ start: true });
  const expiry = Math.ceil((now(deps) + sasLifetimeMs(deps)) / 1000) * 1000;
  const query = {
    se: new Date(expiry).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    sp: 'r',
    sr: 'b',
    rscd: contentDisposition('attachment', name),
    rsct: type || 'application/octet-stream',
  };
  const sig = signature(deps, [key, ...BLOB_FIELDS.map((field) => query[field]), binding]);
  return `/_api/file/sas/${key}?${new URLSearchParams({ ...query, sig })}`;
}

const blobFailure = (status, code, message, extra = {}) =>
  new DataError(message, status, code, { blob: true, ...extra });
const AUTHENTICATION_FAILED =
  'Server failed to authenticate the request. Make sure the value of Authorization header is formed correctly including the signature.';
// The Azure Blob error texts this route answers; the body is built from these constants only, never from an exception.
const BLOB_MESSAGES = new Map([
  ['AuthenticationFailed', AUTHENTICATION_FAILED],
  ['BlobNotFound', 'The specified blob does not exist.'],
  ['InvalidQueryParameterValue', 'Value for one of the query parameters specified in the request URI is invalid.'],
  ['InvalidRange', 'The range specified is invalid for the current size of the resource.'],
]);
const BLOB_DETAILS = ['Signature did not match.', 'Signature not valid in the specified time frame.'];

const REFUSED_PARAMETERS = new Map(
  ['rscd', 'rsct'].map((name) => [
    name,
    `<QueryParameterName>${name}</QueryParameterName><Reason>${BLOB_LINK_HEADER_REFUSED}</Reason>`,
  ]),
);

// Azure's error body: <Error><Code/><Message/></Error> with RequestId and Time lines, and the code in x-ms-error-code.
// A HEAD answers the same status and headers without the body (the error code is in x-ms-error-code).
function blobError(res, cause, { head, at }) {
  const requestId = randomUUID();
  const code = BLOB_MESSAGES.has(cause.code) ? cause.code : 'InternalError';
  const message = BLOB_MESSAGES.get(code) ?? 'Server encountered an internal error. Please try again after some time.';
  const known = BLOB_DETAILS.find((text) => text === cause.details.detail);
  const detail = known
    ? `<AuthenticationErrorDetail>${known}</AuthenticationErrorDetail>`
    : (REFUSED_PARAMETERS.get(cause.details.parameter) ?? '');
  const body = `<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>${message}\nRequestId:${requestId}\nTime:${new Date(at).toISOString()}</Message>${detail}</Error>`;
  res.writeHead(code === 'InternalError' ? 500 : cause.status, {
    'content-type': 'application/xml',
    'x-content-type-options': 'nosniff',
    'x-ms-error-code': code,
    'x-ms-request-id': requestId,
    'cache-control': 'no-store',
    ...(Number.isSafeInteger(cause.details.size) ? { 'content-range': `bytes */${cause.details.size}` } : {}),
  });
  res.end(head ? undefined : body);
}

// Range or x-ms-range: bytes=<start>-[<end>]; another form is ignored and the whole blob answers (RFC 9110 14.2).
function blobRange(req) {
  const value = req.headers['x-ms-range'] ?? req.headers.range;
  const match = typeof value === 'string' ? /^bytes=(\d{1,15})-(\d{0,15})$/.exec(value.trim()) : null;
  if (!match) return null;
  return { start: Number(match[1]), end: match[2] === '' ? undefined : Number(match[2]) };
}

// The read URL's fields once its signature over them, this browser's binding and its expiry hold; else 403
// AuthenticationFailed, checked whole before anything else is said.
function readUrlFields(blobPath, url, deps, container) {
  const query = url.searchParams;
  const fields = Object.fromEntries(BLOB_FIELDS.map((field) => [field, query.get(field) ?? '']));
  const binding = deps.owner({ start: false });
  const expected = Buffer.from(
    signature(deps, [blobPath, ...BLOB_FIELDS.map((field) => fields[field]), binding ?? '']),
  );
  const given = Buffer.from(query.get('sig') ?? '');
  if (
    !binding ||
    blobPath.split('/')[0] !== container ||
    fields.sp !== 'r' ||
    fields.sr !== 'b' ||
    expected.length !== given.length ||
    !timingSafeEqual(expected, given)
  )
    throw blobFailure(403, 'AuthenticationFailed', AUTHENTICATION_FAILED, { detail: 'Signature did not match.' });
  const expiry = Date.parse(fields.se);
  if (!Number.isFinite(expiry) || expiry <= now(deps))
    throw blobFailure(403, 'AuthenticationFailed', AUTHENTICATION_FAILED, {
      detail: 'Signature not valid in the specified time frame.',
    });
  return fields;
}

// The type and name that the read URL gives, as Azure sends them.
function readUrlHeader(fields, parameter) {
  const sent = blobLinkHeader(fields[parameter]);
  if (sent === null) throw blobFailure(400, 'InvalidQueryParameterValue', BLOB_LINK_HEADER_REFUSED, { parameter });
  return sent;
}

// The blob (Get Blob, or its properties alone for a HEAD), with Azure's BlobNotFound and InvalidRange.
async function blobObject(storage, blobPath, { head, range }) {
  try {
    const options = range ? { range } : {};
    const object = head ? await storage.head(blobPath) : await storage.get(blobPath, options);
    if (!object) throw blobFailure(404, 'BlobNotFound', 'The specified blob does not exist.');
    return object;
  } catch (error) {
    if (error?.code === 'NotFound') throw blobFailure(404, 'BlobNotFound', 'The specified blob does not exist.');
    if (error?.code !== 'InvalidRange') throw error;
    const properties = await storage.head(blobPath).catch(() => null);
    throw blobFailure(416, 'InvalidRange', 'The range specified is invalid for the current size of the resource.', {
      size: properties?.size,
    });
  }
}

// The local Get Blob behind a read URL. head: Get Blob Properties (HEAD): the same checks and headers, the whole blob's
// length, no body and no range.
async function blobRead(blobPath, req, res, url, deps, { head = false } = {}) {
  const { container, storage } = azureStorage(deps);
  const fields = readUrlFields(blobPath, url, deps, container);
  const type = readUrlHeader(fields, 'rsct'),
    disposition = readUrlHeader(fields, 'rscd');
  const range = head ? null : blobRange(req);
  const object = await blobObject(storage, blobPath, { head, range });
  const partial = Boolean(range && object.range);
  const length = partial ? object.range.end - object.range.start + 1 : object.size;
  const headers = {
    'content-type': type || object.contentType || 'application/octet-stream',
    'content-disposition': disposition || 'attachment',
    'x-content-type-options': 'nosniff',
    'accept-ranges': 'bytes',
    'x-ms-blob-type': 'BlockBlob',
    'cache-control': 'no-store',
    ...(object.etag ? { etag: object.etag } : {}),
    ...(object.lastModified ? { 'last-modified': new Date(object.lastModified).toUTCString() } : {}),
    ...(Number.isSafeInteger(length) ? { 'content-length': String(length) } : {}),
    ...(partial ? { 'content-range': `bytes ${object.range.start}-${object.range.end}/${object.size}` } : {}),
  };
  if (head) res.writeHead(200, headers).end();
  else await sendBlob(res, partial ? 206 : 200, headers, object);
}

async function remove(route, res, deps) {
  const { storage } = azureStorage(deps);
  const { id, note, key } = await azureNote(route, deps, 'delete');
  if (!allowed(deps.store, 'annotation', 'delete', note, deps.identity)) throw deny('annotation', 'delete');
  await write(deps, (writes) => writes.remove('annotation', id, deps.identity));
  const session = uploadsOf(deps.store).get(id);
  if (session) await dropUpload(deps, id, session, storage);
  // The note of an upload without any chunk has no file yet.
  if (key) await deleteFile(deps, storage, key, 'The note was deleted, but its Azure file');
  res.writeHead(204, apiHeaders(deps.portal));
  res.end();
}
