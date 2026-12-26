// The Blob service REST operations the Azure SDKs use for containers, block blobs and index tags, over azure-blob-store.mjs.
// https://learn.microsoft.com/rest/api/storageservices/blob-service-rest-api
import { createHash } from 'node:crypto';
import { AzureStorageError } from './azure-storage-errors.mjs';
import {
  bodyOf,
  decodeXml,
  integerParameter,
  metadataHeaders,
  metadataOf,
  xml,
  xmlReply,
  xmlText,
  xmlValues,
} from './azure-storage-http.mjs';
import { releaseBody } from './storage-provider.mjs';
import { BLOB_LINK_HEADER_REFUSED, blobLinkHeader } from './response-headers.mjs';
import { validBlobContainer } from './storage-settings.mjs';

const MAX_BLOCKS = 50_000;
const MAX_XML = 8 * 1024 * 1024; // a block list of 50,000 entries
const MAX_CHECKED_RANGE = 4 * 1024 * 1024; // the service checksums ranges up to 4 MiB
// HTTP headers a blob keeps for its readers, beside the content type: reply name → request name.
const KEPT_HEADERS = {
  'cache-control': 'x-ms-blob-cache-control',
  'content-disposition': 'x-ms-blob-content-disposition',
  'content-encoding': 'x-ms-blob-content-encoding',
  'content-language': 'x-ms-blob-content-language',
  'content-md5': 'x-ms-blob-content-md5',
};
const LIST_PROPERTIES = {
  'cache-control': 'Cache-Control',
  'content-disposition': 'Content-Disposition',
  'content-encoding': 'Content-Encoding',
  'content-language': 'Content-Language',
  'content-md5': 'Content-MD5',
};
// Request features that would change the result if they were ignored.
const REFUSED_HEADERS = {
  'x-ms-lease-id': 'Leases',
  'x-ms-copy-source': 'Copies from a URL',
  'x-ms-structured-body': 'Structured message bodies',
  'x-ms-content-crc64': 'CRC64 checksums',
  'x-ms-range-get-content-crc64': 'CRC64 checksums',
  'x-ms-encryption-key': 'Customer-provided keys',
  'x-ms-encryption-scope': 'Encryption scopes',
  'x-ms-blob-public-access': 'Public access',
};
const fail = (...args) => new AzureStorageError(...args);
const unsupported = (what) => fail('NotImplemented', `${what} are not simulated by the local Blob endpoint.`);
/** A response header that a download link sets: parameter is rscc, rscd, rsce, rscl or rsct. */
function overrideText(parameter, value) {
  const sent = blobLinkHeader(value);
  if (sent !== null) return sent;
  const elements = { QueryParameterName: parameter, Reason: BLOB_LINK_HEADER_REFUSED };
  throw Object.assign(fail('InvalidQueryParameterValue'), { elements });
}
const httpDate = (iso) => new Date(iso).toUTCString();

const seconds = (text) => Math.floor(Date.parse(text) / 1000);
/** guard(current) for a request's conditional headers; reads answer 304 where writes answer 412. */
function conditions(headers, { read = false } = {}) {
  const unmet = () => fail(read ? 'NotModified' : 'ConditionNotMet');
  const match = headers['if-match'],
    noneMatch = headers['if-none-match'],
    since = headers['if-modified-since'],
    until = headers['if-unmodified-since'];
  const tagged = headers['x-ms-if-tags'] === undefined ? null : tagCondition(headers['x-ms-if-tags']);
  return (current) => {
    if (tagged && !tagged(current?.tags ?? {})) throw fail('ConditionNotMet');
    if (match !== undefined && !(current && (match === '*' || match === current.etag))) throw fail('ConditionNotMet');
    if (!current) return;
    if (noneMatch === '*' && !read) throw fail('BlobAlreadyExists');
    if (noneMatch === '*' || noneMatch === current.etag) throw unmet();
    if (since !== undefined && seconds(current.lastModified) <= seconds(since)) throw unmet();
    if (until !== undefined && seconds(current.lastModified) > seconds(until)) throw fail('ConditionNotMet');
  };
}
// A signature with only the create permission may write a new blob but not replace one.
const createOnly = (granted, guard) => (current) => {
  guard(current);
  if (current && granted !== null && !granted.includes('w')) throw fail('AuthorizationPermissionMismatch');
};

const TAG_TEXT = /^[A-Za-z0-9 +\-./:=_]*$/;
function checkedTags(entries) {
  const tags = {};
  for (const [name, value] of entries) {
    if (!name || name.length > 128 || value.length > 256 || !TAG_TEXT.test(name) || !TAG_TEXT.test(value))
      throw fail('InvalidTag');
    if (Object.hasOwn(tags, name)) throw fail('InvalidTag', 'A tag name appears twice.');
    Object.defineProperty(tags, name, { value, enumerable: true, configurable: true, writable: true });
  }
  if (Object.keys(tags).length > 10) throw fail('TagsTooLarge');
  return tags;
}
function tagsOf(headers, granted) {
  if (!headers['x-ms-tags']) return {};
  if (granted !== null && !granted.includes('t')) throw fail('AuthorizationPermissionMismatch');
  return checkedTags(new URLSearchParams(headers['x-ms-tags']));
}
const tagSet = (tags) =>
  xml('Tags', [
    xml(
      'TagSet',
      Object.entries(tags).map(([name, value]) => xml('Tag', [xml('Key', name), xml('Value', value)])),
    ),
  ]);

// Tag expressions: comparisons of "key" (or @container) with 'text'. A search joins them with AND; a condition also takes
// OR, <> and parentheses. https://learn.microsoft.com/rest/api/storageservices/find-blobs-by-tags
const COMPARE = {
  '=': (a, b) => a === b,
  '<>': (a, b) => a !== b,
  '>': (a, b) => a > b,
  '>=': (a, b) => a >= b,
  '<': (a, b) => a < b,
  '<=': (a, b) => a <= b,
};
const TAG_TOKEN = /\s*(?:'([^']*)'|"([^"]+)"|([=<>]+|[()])|([@\w]+))/y;
const invalidExpression = (code) => fail(code, 'The tag expression is not valid.');
function tagTokens(text, code) {
  const tokens = [];
  TAG_TOKEN.lastIndex = 0;
  while (text.slice(TAG_TOKEN.lastIndex).trim()) {
    const [match, value, quoted, sign, word] = TAG_TOKEN.exec(text) ?? [];
    if (!match) throw invalidExpression(code);
    tokens.push({ value, name: quoted ?? word, sign, keyword: word?.toUpperCase() });
  }
  return tokens;
}
/** One comparison at the front of tokens → { name, matches(tags) }. */
function tagComparison(tokens, code) {
  const [{ name } = {}, { sign } = {}, { value } = {}] = tokens.splice(0, 3);
  if (name === undefined || !Object.hasOwn(COMPARE, sign ?? '') || value === undefined) throw invalidExpression(code);
  const matches = (tags) => (Object.hasOwn(tags, name) ? COMPARE[sign](tags[name], value) : sign === '<>');
  return { name, matches, sign };
}
/** A search expression → { names, matches(container, tags) }; names are the tags a result shows. */
function tagFilter(where) {
  const code = 'InvalidQueryParameterValue',
    tokens = tagTokens(where, code),
    terms = [];
  for (;;) {
    const term = tagComparison(tokens, code);
    if (term.sign === '<>') throw invalidExpression(code);
    terms.push(term);
    if (!tokens.length) break;
    if (tokens.shift().keyword !== 'AND') throw invalidExpression(code);
  }
  return {
    names: new Set(terms.map(({ name }) => name)),
    matches: (container, tags) => terms.every((term) => term.matches({ ...tags, '@container': container })),
  };
}
/** An x-ms-if-tags expression → matches(tags). */
function tagCondition(text) {
  const code = 'InvalidHeaderValue',
    tokens = tagTokens(text, code);
  const accept = (keyword) => tokens[0]?.keyword === keyword && Boolean(tokens.shift());
  function term() {
    if (tokens[0]?.sign !== '(') return tagComparison(tokens, code).matches;
    tokens.shift();
    const inner = either();
    if (tokens.shift()?.sign !== ')') throw invalidExpression(code);
    return inner;
  }
  function both() {
    const terms = [term()];
    while (accept('AND')) terms.push(term());
    return (tags) => terms.every((matches) => matches(tags));
  }
  function either() {
    const terms = [both()];
    while (accept('OR')) terms.push(both());
    return (tags) => terms.some((matches) => matches(tags));
  }
  const matches = either();
  if (tokens.length) throw invalidExpression(code);
  return matches;
}

function propertyHeaders(blob) {
  return {
    ...blob.headers,
    ...metadataHeaders(blob.metadata),
    etag: blob.etag,
    'last-modified': httpDate(blob.lastModified),
    'content-type': blob.contentType,
    'accept-ranges': 'bytes',
    'x-ms-creation-time': httpDate(blob.created),
    'x-ms-blob-type': 'BlockBlob',
    'x-ms-lease-status': 'unlocked',
    'x-ms-lease-state': 'available',
    'x-ms-server-encrypted': 'true',
    'x-ms-tag-count': Object.keys(blob.tags).length || null,
  };
}
const written = (blob) => ({
  etag: blob.etag,
  'last-modified': httpDate(blob.lastModified),
  'x-ms-request-server-encrypted': 'true',
});
const keptHeaders = (headers) =>
  Object.fromEntries(
    Object.entries(KEPT_HEADERS)
      .map(([name, source]) => [name, headers[source]])
      .filter(([, value]) => value),
  );

/** The request body, checked against Content-MD5; result.md5 is its checksum once it was read. */
async function* checkedBody(req, result) {
  const hash = createHash('md5'); // NOSONAR: the checksum the protocol defines, not a security control
  for await (const chunk of req) {
    hash.update(chunk);
    yield chunk;
  }
  result['content-md5'] = hash.digest('base64');
  const expected = req.headers['content-md5'];
  if (expected && expected !== result['content-md5']) throw fail('Md5Mismatch');
}

function rangeOf(headers, size) {
  const text = headers['x-ms-range'] ?? headers.range;
  if (!text) return null;
  const [match, first, last] = /^bytes=(\d+)-(\d*)$/.exec(text) ?? [];
  if (!match) throw fail('InvalidHeaderValue');
  const start = Number(first),
    end = Math.min(last ? Number(last) : size - 1, size - 1);
  if (start >= size || end < start) throw fail('InvalidRange', undefined, { 'content-range': `bytes */${size}` });
  return { start, end };
}

const encodeMarker = (name) => Buffer.from(name).toString('base64url');
const decodeMarker = (marker) => Buffer.from(marker ?? '', 'base64url').toString();
/** One page of sorted { name } items after the request's marker. */
function pageOf(items, query) {
  const after = decodeMarker(query.get('marker')),
    size = Math.min(integerParameter(query, 'maxresults', { min: 1, max: 1e9, fallback: 5000 }), 5000);
  const rest = after ? items.filter(({ name }) => Buffer.compare(Buffer.from(name), Buffer.from(after)) > 0) : items;
  const page = rest.slice(0, size);
  return { page, next: rest.length > size ? encodeMarker(page.at(-1).name) : '' };
}
const nameXml = (name) =>
  /[^\t\n\r\x20-\uFFFD]/.test(name) // characters XML cannot carry
    ? `<Name Encoded="true">${xmlText(encodeURIComponent(name))}</Name>`
    : xml('Name', name);
const metadataXml = (metadata) =>
  xml(
    'Metadata',
    Object.entries(metadata).map(([name, value]) => xml(name, value)),
  );

function blockId(value) {
  if (!value || value.length > 88 || Buffer.from(value, 'base64').toString('base64') !== value)
    throw fail('InvalidBlockId');
  return value;
}
function refuseUnsupported({ headers, query }) {
  for (const [name, what] of Object.entries(REFUSED_HEADERS)) if (headers[name] !== undefined) throw unsupported(what);
  if (query.has('snapshot') || query.has('versionid')) throw unsupported('Snapshots and versions');
}

/** route(request) of the Blob service; origin() is the endpoint's own address, for listings. */
export function blobRoutes({ blobs, origin }) {
  const enumeration = (account, container, content) => {
    const owner = container === undefined ? '' : ` ContainerName="${xmlText(container)}"`;
    const endpoint = `ServiceEndpoint="${xmlText(origin())}/${account}/"`;
    return `<EnumerationResults ${endpoint}${owner}>${content.join('')}</EnumerationResults>`;
  };
  const included = (query, name) => (query.get('include') ?? '').split(',').includes(name);

  async function listContainers({ account, query }) {
    const prefix = query.get('prefix') ?? '';
    const all = (await blobs.containers(account)).filter(({ name }) => name.startsWith(prefix));
    const { page, next } = pageOf(all, query);
    const item = ({ name, etag, lastModified, metadata }) =>
      xml('Container', [
        xml('Name', name),
        xml('Properties', [
          xml('Last-Modified', httpDate(lastModified)),
          xml('Etag', etag),
          xml('LeaseStatus', 'unlocked'),
          xml('LeaseState', 'available'),
        ]),
        included(query, 'metadata') ? metadataXml(metadata) : '',
      ]);
    return xmlReply(
      200,
      enumeration(account, undefined, [
        xml('Prefix', prefix),
        xml('Containers', page.map(item)),
        xml('NextMarker', next),
      ]),
    );
  }

  async function findByTags({ account, query }, container) {
    const where = query.get('where') ?? '';
    const { names, matches } = tagFilter(where);
    const found = await blobs.findByTags(account, container, matches);
    // A result shows only the tags the expression names.
    const shown = (tags) => tagSet(Object.fromEntries(Object.entries(tags).filter(([name]) => names.has(name))));
    const items = found.map((item) => ({ ...item, blob: item.name, name: `${item.container}/${item.name}` }));
    const { page, next } = pageOf(items, query);
    const item = ({ blob, container: owner, tags }) =>
      xml('Blob', [nameXml(blob), xml('ContainerName', owner), shown(tags)]);
    return xmlReply(
      200,
      enumeration(account, undefined, [xml('Where', where), xml('Blobs', page.map(item)), xml('NextMarker', next)]),
    );
  }

  async function listBlobs({ account, query }, container) {
    const prefix = query.get('prefix') ?? '',
      delimiter = query.get('delimiter') ?? '';
    const items = new Map(); // a virtual folder appears once, at its first blob
    for (const blob of await blobs.list(account, container)) {
      if (!blob.name.startsWith(prefix)) continue;
      const cut = delimiter ? blob.name.indexOf(delimiter, prefix.length) : -1;
      const folder = cut < 0 ? null : blob.name.slice(0, cut + delimiter.length);
      if (folder) items.set(`${folder}/`, { name: folder, folder: true });
      else items.set(blob.name, blob);
    }
    const { page, next } = pageOf([...items.values()], query);
    const content = [];
    for (const item of page)
      content.push(item.folder ? xml('BlobPrefix', [nameXml(item.name)]) : blobXml(await item.details(), query));
    return xmlReply(
      200,
      enumeration(account, container, [
        xml('Prefix', prefix),
        delimiter ? xml('Delimiter', delimiter) : '',
        xml('Blobs', content),
        xml('NextMarker', next),
      ]),
    );
  }
  function blobXml(blob, query) {
    const tagCount = Object.keys(blob.tags).length;
    return xml('Blob', [
      nameXml(blob.name),
      xml('Properties', [
        xml('Creation-Time', httpDate(blob.created)),
        xml('Last-Modified', httpDate(blob.lastModified)),
        xml('Etag', blob.etag),
        xml('Content-Length', blob.size),
        xml('Content-Type', blob.contentType),
        ...Object.entries(LIST_PROPERTIES)
          .filter(([name]) => blob.headers[name])
          .map(([name, element]) => xml(element, blob.headers[name])),
        xml('BlobType', 'BlockBlob'),
        xml('AccessTier', 'Hot'),
        xml('LeaseStatus', 'unlocked'),
        xml('LeaseState', 'available'),
        xml('ServerEncrypted', 'true'),
        tagCount ? xml('TagCount', tagCount) : '',
      ]),
      included(query, 'metadata') ? metadataXml(blob.metadata) : '',
      included(query, 'tags') && tagCount ? tagSet(blob.tags) : '',
    ]);
  }

  const containerHeaders = (item) => ({
    ...metadataHeaders(item.metadata),
    etag: item.etag,
    'last-modified': httpDate(item.lastModified),
    'x-ms-lease-status': 'unlocked',
    'x-ms-lease-state': 'available',
    'x-ms-has-immutability-policy': 'false',
    'x-ms-has-legal-hold': 'false',
  });
  const versionHeaders = ({ etag, lastModified }) => ({ etag, 'last-modified': httpDate(lastModified) });

  // Operations by `<method> <restype>:<comp>`: [SAS resource type, permission letters, run(request, container, req)].
  const service = {
    'GET :list': ['s', 'l', (request) => listContainers(request)],
    'GET :blobs': ['s', 'f', (request) => findByTags(request)],
    'GET service:properties': [
      's',
      'r',
      () =>
        xmlReply(200, xml('StorageServiceProperties', [xml('Cors', []), xml('DefaultServiceVersion', '2021-12-02')])),
    ],
    'GET account:properties': ['s', 'rl', () => accountInformation()],
    'HEAD account:properties': ['s', 'rl', () => accountInformation()],
  };
  const accountInformation = () => ({
    status: 200,
    headers: { 'x-ms-sku-name': 'Standard_LRS', 'x-ms-account-kind': 'StorageV2', 'x-ms-is-hns-enabled': 'false' },
  });
  const containerProperties = async ({ account }, container) => ({
    status: 200,
    headers: containerHeaders(await blobs.existing(account, container)),
  });
  const container = {
    'PUT container:': [
      'c',
      'cw',
      async ({ account }, name, req) => ({
        status: 201,
        headers: versionHeaders(await blobs.createContainer(account, name, metadataOf(req))),
      }),
    ],
    'GET container:': ['c', 'r', containerProperties],
    'HEAD container:': ['c', 'r', containerProperties],
    'GET container:metadata': ['c', 'r', containerProperties],
    'HEAD container:metadata': ['c', 'r', containerProperties],
    'PUT container:metadata': [
      'c',
      'w',
      async ({ account }, name, req) => ({
        status: 200,
        headers: versionHeaders(await blobs.setContainerMetadata(account, name, metadataOf(req))),
      }),
    ],
    'GET container:acl': [
      'c',
      'r',
      async ({ account }, name) =>
        xmlReply(200, xml('SignedIdentifiers', []), versionHeaders(await blobs.existing(account, name))),
    ],
    'DELETE container:': [
      'c',
      'd',
      async ({ account }, name) => {
        await blobs.deleteContainer(account, name);
        return { status: 202 };
      },
    ],
    'GET container:list': ['c', 'l', (request, name) => listBlobs(request, name)],
    'GET container:blobs': ['c', 'f', (request, name) => findByTags(request, name)],
    'GET account:properties': service['GET account:properties'],
  };

  // --- Blobs: run(context, req, granted) with context { account, container, blob, headers, query }.
  const at = ({ account, container: name, blob }) => [account, name, blob];
  async function download(context, req) {
    const { headers, query } = context;
    const blob = await blobs.found(...at(context));
    conditions(headers, { read: true })(blob);
    const range = rangeOf(headers, blob.size),
      reply = propertyHeaders(blob);
    for (const [name, override] of [
      ['cache-control', 'rscc'],
      ['content-disposition', 'rscd'],
      ['content-encoding', 'rsce'],
      ['content-language', 'rscl'],
      ['content-type', 'rsct'],
    ])
      if (query.get(override)) reply[name] = overrideText(override, query.get(override));
    reply['content-length'] = range ? range.end - range.start + 1 : blob.size;
    if (req.method === 'HEAD') return { status: 200, headers: { ...reply, 'content-length': blob.size } };
    const checked = range !== null && headers['x-ms-range-get-content-md5'] === 'true';
    if (checked && reply['content-length'] > MAX_CHECKED_RANGE) throw fail('OutOfRangeQueryParameterValue');
    const { body, etag } = await blobs.read(...at(context), range ? { range } : {});
    // Replaced since: these bytes do not belong to the length, range and headers above.
    if (etag !== blob.etag && (await blobs.head(...at(context)))?.etag !== blob.etag) {
      releaseBody(body);
      return download(context, req);
    }
    if (!range) return { status: 200, headers: reply, body };
    reply['content-range'] = `bytes ${range.start}-${range.end}/${blob.size}`;
    if (reply['content-md5']) reply['x-ms-blob-content-md5'] = reply['content-md5'];
    delete reply['content-md5'];
    if (!checked) return { status: 206, headers: reply, body };
    const chunks = [];
    for await (const chunk of body) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    reply['content-md5'] = createHash('md5').update(bytes).digest('base64'); // NOSONAR: the checksum the protocol defines
    return { status: 206, headers: reply, body: bytes };
  }
  async function upload(context, req, granted) {
    const { headers } = context;
    if (headers['x-ms-blob-type'] === undefined) throw fail('MissingRequiredHeader', 'x-ms-blob-type is required.');
    if (headers['x-ms-blob-type'] !== 'BlockBlob') throw unsupported('Page and append blobs');
    const kept = keptHeaders(headers);
    const properties = {
      contentType: headers['x-ms-blob-content-type'] ?? headers['content-type'],
      headers: kept,
      metadata: metadataOf(req),
      tags: tagsOf(headers, granted),
    };
    const guard = createOnly(granted, conditions(headers));
    guard(await blobs.head(...at(context))); // answers before a large body is stored; the write checks again
    const blob = await blobs.put(...at(context), checkedBody(req, kept), properties, guard);
    return { status: 201, headers: { ...written(blob), 'content-md5': kept['content-md5'] } };
  }
  async function stageBlock(context, req) {
    const checked = {};
    await blobs.stage(...at(context), blockId(context.query.get('blockid')), checkedBody(req, checked));
    return { status: 201, headers: { 'content-md5': checked['content-md5'], 'x-ms-request-server-encrypted': 'true' } };
  }
  async function commitBlocks(context, req, granted) {
    const { headers } = context;
    const text = (await bodyOf(req, MAX_XML)).toString('utf8');
    if (!/<BlockList\s*(?:\/>|>)/.test(text)) throw fail('InvalidXmlDocument');
    const blocks = [...text.matchAll(/<(Latest|Uncommitted|Committed)>([^<]*)<\/\1>/g)].map(([, from, id]) => ({
      from,
      id: blockId(decodeXml(id).trim()),
    }));
    if (blocks.length > MAX_BLOCKS) throw fail('InvalidBlockList');
    const properties = {
      contentType: headers['x-ms-blob-content-type'],
      headers: keptHeaders(headers),
      metadata: metadataOf(req),
      tags: tagsOf(headers, granted),
    };
    const guard = createOnly(granted, conditions(headers));
    return { status: 201, headers: written(await blobs.commit(...at(context), blocks, properties, guard)) };
  }
  async function blockList(context) {
    const type = context.query.get('blocklisttype') ?? 'committed';
    const current = await blobs.head(...at(context)),
      staged = await blobs.stagedBlocks(...at(context));
    if (!current && !staged.length) throw fail('BlobNotFound');
    const blocks = (name, items) =>
      xml(
        name,
        items.map(({ id, size }) => xml('Block', [xml('Name', id), xml('Size', size)])),
      );
    return xmlReply(
      200,
      xml('BlockList', [
        type === 'uncommitted' ? '' : blocks('CommittedBlocks', current?.blocks ?? []),
        type === 'committed' ? '' : blocks('UncommittedBlocks', staged),
      ]),
      current ? { ...versionHeaders(current), 'x-ms-blob-content-length': current.size } : {},
    );
  }
  async function getTags(context) {
    const blob = await blobs.found(...at(context));
    conditions(context.headers)(blob);
    return xmlReply(200, tagSet(blob.tags));
  }
  async function setTags(context, req) {
    const text = (await bodyOf(req, 64 * 1024)).toString('utf8');
    const tags = [...text.matchAll(/<Tag>(.*?)<\/Tag>/gs)].map(([, tag]) => [
      xmlValues(tag, 'Key')[0] ?? '',
      xmlValues(tag, 'Value')[0] ?? '',
    ]);
    await blobs.setTags(...at(context), checkedTags(tags), conditions(context.headers));
    return { status: 204 };
  }
  const change = (changesOf) => async (context, req) => {
    const blob = await blobs.update(...at(context), changesOf(context, req), conditions(context.headers));
    return { status: 200, headers: written(blob) };
  };
  const blobOperations = {
    'GET ': ['r', download],
    'HEAD ': ['r', download],
    'PUT ': ['cw', upload],
    'DELETE ': [
      'd',
      async (context) => {
        await blobs.remove(...at(context), conditions(context.headers));
        return { status: 202, headers: { 'x-ms-delete-type-permanent': 'true' } };
      },
    ],
    'PUT block': ['cw', stageBlock],
    'PUT blocklist': ['cw', commitBlocks],
    'GET blocklist': ['r', blockList],
    'GET tags': ['t', getTags],
    'PUT tags': ['t', setTags],
    'GET metadata': [
      'r',
      async (context) => ({ status: 200, headers: propertyHeaders(await blobs.found(...at(context))) }),
    ],
    'PUT metadata': ['w', change((_context, req) => ({ metadata: metadataOf(req) }))],
    'PUT properties': [
      'w',
      change(({ headers }) => ({ contentType: headers['x-ms-blob-content-type'], headers: keptHeaders(headers) })),
    ],
  };

  // Refusing an operation still requires a valid signature, so its access is that of a plain request.
  const refusal = (access, what) => ({
    access: { permission: 'racwdltf', ...access },
    run: () => {
      throw unsupported(what);
    },
  });

  return function route(request) {
    const { method, query, path, headers } = request;
    const [name = '', ...rest] = path,
      blob = rest.join('/'),
      comp = query.get('comp') ?? '';
    const guarded = (run) => async (req, granted) => {
      refuseUnsupported(request);
      return run(req, granted);
    };
    if (!blob) {
      const operations = name ? container : service;
      const id = `${method} ${query.get('restype') ?? ''}:${comp}`;
      const what = `${method} requests with comp=${comp || '(none)'}`;
      if (!Object.hasOwn(operations, id))
        return refusal({ type: name ? 'c' : 's', container: name || undefined }, what);
      const [type, permission, run] = operations[id];
      return {
        access: { type, permission, container: name || undefined },
        run: guarded((req) => {
          if (name && !validBlobContainer(name)) throw fail('InvalidResourceName');
          return run(request, name, req);
        }),
      };
    }
    const id = `${method} ${comp}`;
    if (!Object.hasOwn(blobOperations, id))
      return refusal({ type: 'o', container: name, blob }, `${method} requests with comp=${comp || '(none)'}`);
    const [permission, run] = blobOperations[id];
    const context = { account: request.account, container: name, blob, headers, query };
    return {
      access: { type: 'o', permission, container: name, blob },
      run: guarded((req, granted) => run(context, req, granted)),
    };
  };
}
