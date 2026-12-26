// https://learn.microsoft.com/en-us/connectors/azureblob/ gives operation ids, parameters and metadata.
// This opt-in local model uses paths as file identifiers. A dataset selects no host or URL.
import { DataError } from './data-error.mjs';
import { guardProvider, ProviderError } from './storage-provider.mjs';
import { mimeOfName } from './dataverse-files.mjs';
import { validateBlobConnection } from './connection-settings.mjs';

const MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_TYPE = 'application/octet-stream';
const invalid = () => new DataError('Invalid local Blob action parameters.', 400, 'InvalidRequest');
const unsupported = () => new DataError('This Blob action option is not simulated.', 501, 'OperationUnsupported');
const missing = () => new ProviderError('NotFound', 'The local blob does not exist.');
function bound(size) {
  if (size > MAX_BYTES) throw new ProviderError('TooLarge', 'Local Blob actions accept at most 4 MiB.');
}

// Providers lower-case keys. Encode individual path segments so distinct blob names stay distinct.
// Keep every connection under a reserved prefix, separate from Dataverse, portal and SharePoint keys.
const ROOT = 'workflow-blobs/';
export const blobContainerKey = (account, container) => `${ROOT}${account}/` + (container ? `${container}/` : '');
const encodeName = (parts) => parts.map((segment) => Buffer.from(segment).toString('hex')).join('/');
/** The blob name of a key below its container's prefix. */
export const blobNameOf = (encoded) =>
  encoded
    .split('/')
    .map((part) => Buffer.from(part, 'hex').toString())
    .join('/');
/** The provider key of a blob name. The Blob endpoint accepts names the connector's paths cannot carry (`#`, `?`, `:`). */
export function blobKey(account, container, name) {
  const parts = name.split('/');
  if (!name.isWellFormed() || name.length > 1024 || parts.some((item) => !item || item === '.' || item === '..'))
    throw invalid();
  return blobContainerKey(account, container) + encodeName(parts);
}
function blobPath({ account, container }, input, folder = false) {
  if (typeof input !== 'string' || !input.isWellFormed() || input.length > 1024 || /[\\?#:\p{Cc}]/u.test(input))
    throw invalid();
  const parts = input.replace(/^\//, '').split('/');
  if (parts.shift() !== container) throw invalid();
  if (folder && parts.at(-1) === '') parts.pop();
  if ((!folder && !parts.length) || parts.some((item) => !item || item === '.' || item === '..')) throw invalid();
  const root = blobContainerKey(account, container);
  const encoded = encodeName(parts);
  const path = '/' + [container, ...parts].join('/');
  return { key: root + encoded + (folder && encoded ? '/' : ''), path };
}

function metadata(path, item) {
  const name = path.split('/').at(-1);
  return {
    Id: path,
    Name: name,
    DisplayName: name,
    Path: path,
    IsFolder: !item,
    Size: item?.size ?? 0,
    LastModified: item?.lastModified ?? null,
    MediaType: item ? (item.contentType ?? mimeOfName(name) ?? DEFAULT_TYPE) : null,
    ETag: item?.etag ?? null,
    FileLocator: path,
  };
}

function bytesOf(body) {
  if (typeof body === 'string' || body instanceof Uint8Array) {
    bound(Buffer.byteLength(body));
    return Buffer.from(body);
  }
  const encoded = body?.$content;
  if (typeof encoded !== 'string') throw invalid();
  bound(Buffer.byteLength(encoded, 'base64'));
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) throw invalid();
  return bytes;
}

function write(context, ref, p, conditions) {
  const type = p['Content-Type'] ?? p.body?.['$content-type'] ?? DEFAULT_TYPE;
  if (typeof type !== 'string' || !type || type.length > 256 || /[^\x20-\x7e]/.test(type)) throw invalid();
  return put(context, ref, bytesOf(p.body), type, conditions);
}

async function put({ provider, signal }, ref, bytes, contentType, conditions) {
  signal?.throwIfAborted();
  const item = await provider.put(ref.key, bytes, { ...conditions, contentType, signal });
  return { statusCode: 200, body: metadata(ref.path, item) };
}

async function read({ provider, signal }, ref) {
  const source = await provider.get(ref.key, { signal });
  const chunks = [];
  let size = 0;
  for await (const chunk of source.body) {
    signal?.throwIfAborted();
    size += chunk.length;
    bound(size);
    chunks.push(Buffer.from(chunk));
  }
  return { bytes: Buffer.concat(chunks), type: source.contentType ?? DEFAULT_TYPE };
}

async function content(context, ref, infer = false) {
  if (typeof infer !== 'boolean') throw invalid();
  const { bytes, type } = await read(context, ref);
  const contentType = (infer && mimeOfName(ref.path)) || type;
  return { statusCode: 200, body: { '$content-type': contentType, $content: bytes.toString('base64') } };
}

async function info({ provider }, ref) {
  const item = await provider.head(ref.key);
  if (!item) throw missing();
  return { statusCode: 200, body: metadata(ref.path, item) };
}

// Bound a listing instead of silently returning a truncated page. Virtual folders have no stored properties.
async function list({ provider }, ref, flat = false) {
  if (typeof flat !== 'boolean') throw invalid();
  const { items, continuation } = await provider.list(ref.key, { pageSize: 1000 });
  if (continuation) throw unsupported();
  const values = new Map();
  for (const item of items) {
    if (!item.key.startsWith(ref.key)) throw invalid();
    const segments = item.key.slice(ref.key.length).split('/');
    const isFolder = !flat && segments.length > 1;
    const parts = isFolder ? [segments[0]] : segments;
    const path = ref.path + '/' + blobNameOf(parts.join('/'));
    values.set(path + (isFolder ? '/' : ''), metadata(path, isFolder ? null : item));
  }
  return { statusCode: 200, body: { value: [...values.values()] } };
}

const labels = ['extractSensitivityLabel', 'purviewAccountName'];
const action = (fields, run) => (ctx, p) => {
  if (Object.keys(p).some((key) => key !== 'dataset' && !fields.includes(key))) throw invalid();
  if (p.extractSensitivityLabel || p.purviewAccountName || p.nextPageMarker) throw unsupported();
  return run(ctx, p);
};
const actions = {
  CreateFile_V2: action(['folderPath', 'name', 'body', 'Content-Type'], (ctx, p) => {
    if (typeof p.name !== 'string' || !p.name || p.name.includes('/')) throw invalid();
    const folder = blobPath(ctx, p.folderPath, true);
    return write(ctx, blobPath(ctx, folder.path + '/' + p.name), p);
  }),
  UpdateFile_V2: action(['id', 'body', 'Content-Type'], (ctx, p) =>
    write(ctx, blobPath(ctx, p.id), p, { ifMatch: '*' }),
  ),
  GetFileContent_V2: action(['id', 'inferContentType', ...labels], (ctx, p) =>
    content(ctx, blobPath(ctx, p.id), p.inferContentType),
  ),
  GetFileContentByPath_V2: action(['path', 'inferContentType', ...labels], (ctx, p) =>
    content(ctx, blobPath(ctx, p.path), p.inferContentType),
  ),
  GetFileMetadata_V2: action(['id', ...labels], (ctx, p) => info(ctx, blobPath(ctx, p.id))),
  GetFileMetadataByPath_V2: action(['path', ...labels], (ctx, p) => info(ctx, blobPath(ctx, p.path))),
  ListRootFolder_V4: action(['nextPageMarker'], ({ container }) => ({
    statusCode: 200,
    body: { value: [metadata('/' + container, null)] },
  })),
  ListFolder_V4: action(['id', 'useFlatListing', 'nextPageMarker', ...labels], (ctx, p) =>
    list(ctx, blobPath(ctx, p.id, true), p.useFlatListing),
  ),
  CopyFile_V2: action(['source', 'destination', 'overwrite'], async (ctx, p) => {
    if (p.overwrite !== undefined && typeof p.overwrite !== 'boolean') throw invalid();
    const destination = blobPath(ctx, p.destination);
    const { bytes, type } = await read(ctx, blobPath(ctx, p.source));
    return put(ctx, destination, bytes, type, p.overwrite ? {} : { ifNoneMatch: '*' });
  }),
  DeleteFile_V2: action(['id'], async (ctx, p) => {
    if (!(await ctx.provider.delete(blobPath(ctx, p.id).key))) throw missing();
    return { statusCode: 204, body: null };
  }),
};

function binding(entry, instances, counters) {
  validateBlobConnection(entry, 'connection');
  const { account, container, storage } = entry.settings.parameters;
  if (!Object.hasOwn(instances, storage))
    throw new DataError('The local Blob storage provider is missing.', 503, 'ProviderUnavailable');
  const provider = guardProvider(instances[storage], { counters });
  const endpoint = 'https://' + account + '.blob.core.windows.net';
  return { account, container, provider, datasets: [account, 'AccountNameFromSettings', endpoint, endpoint + '/'] };
}

export function azureBlobConnectors(connections, instances, counters) {
  const entries = new Map();
  for (const [id, entry] of Object.entries(connections ?? {})) {
    if (entry?.provider === 'azure-blob') entries.set(id, binding(entry, instances, counters));
  }
  if (!entries.size) return [];
  const operations = Object.keys(actions);
  return [
    {
      id: 'azure-blob',
      connectors: ['shared_azureblob'],
      operations,
      capability: {
        name: 'azure-blob',
        version: 1,
        kind: 'provider',
        level: 'behaviour',
        operations: [
          ...operations.map((name) => ({ name, level: 'behaviour' })),
          { name: 'nativeBlobParity', level: 'contract' },
        ],
        requires: ['providers.storage'],
        principal: 'none',
        stateOwner: 'storage',
        lifecycle: 'per-call',
      },
      async invoke({ operationId, parameters: p }, { connectionId, signal }) {
        const ctx = entries.get(connectionId);
        if (!ctx) throw new DataError('A local Blob connection is required.', 409, 'ConnectionNotBound');
        if (!ctx.datasets.includes(p?.dataset))
          throw new DataError('This dataset is outside the local Blob connection.', 403, 'PermissionDenied');
        signal?.throwIfAborted();
        return actions[operationId]({ ...ctx, signal }, p);
      },
    },
  ];
}
