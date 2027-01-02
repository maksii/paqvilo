// OData $batch for the simulated Dataverse Web API. Parses multipart/mixed
// batch requests and runs each embedded request through a caller-supplied
// dispatch function, so the router stays the single place that answers requests.
import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from './node-builtins.mjs';
import { stringifyExactJson } from './exact-numeric.mjs';
import { ODataJsonError, multipleRoots, nodeName, nodeValue, readODataJson } from './dataverse-json-reader.mjs';
import { recordHttpError } from './trace-store.mjs';
import { storesValues, urlQuery } from './dataverse-request-log.mjs';

const MAX_REQUESTS = 1000;
const JSON_TYPE = 'application/json; odata.metadata=minimal; odata.streaming=true';
const FRAME_CODE = '0x80048d19';
const FRAME_ERROR = 'Stream was not readable.';
// The native wording after "InnerException" is a guess.
const JSON_BATCH =
  "Error identified in Payload provided by the user for Entity :''  ---->  InnerException : Batch content must be multipart/mixed.";
// The batch reader takes each part URL as a .NET Uri, which refuses a string over 0xFFF0 characters: a part URL of 65,530
// characters, relative or absolute, refuses the whole batch (live cov3-cross batch-part-url-*); 52,825 is served.
const MAX_URL = 0xfff0;
const URL_TOO_LONG = 'Invalid URI: The Uri string is too long.';
const URL_CODE = '0x80060888';
const READ_WITH_LENGTH = "An internal error 'ODataBatchReaderStreamBuffer_ReadWithLength' occurred.";
const ROLLBACK = Symbol('rollback');
// Matches "name@odata.bind": "$1" and "name@odata.id": "$1" values; group 2 is the Content-ID.
const REFERENCE = /("[^"\n]*@odata\.(?:bind|id)"\s*:\s*)"\$([^"/\s]+)"/g;

export const reasonPhrase = (status) => STATUS_CODES[status] ?? 'Unknown';

function invalid(message, innerCode = FRAME_CODE) {
  return Object.assign(new Error(message), { status: 400, code: 'InvalidBatch', details: { innerCode } });
}

const unreadableJson = (message) => invalid(message, URL_CODE);

// A request the batch reader does not take is answered before the service (live open3 batch.type.*).
const REFUSED_TYPE = {
  type: `The batch request must have 'multipart/mixed' or 'application/json' as the media type.`,
  boundary: 'The batch request must have a boundary specification in the "Content-Type" header.',
  header: 'The batch request must have a "Content-Type" header.',
};
/** The message a $batch with this Content-Type is refused with, or null. */
export function refusedBatchType(contentType) {
  const [type, ...parameters] = String(contentType ?? '')
    .split(';')
    .map((part) => part.trim());
  if (/^application\/json$/i.test(type)) return null;
  const boundary = parameters.find((part) => /^boundary\s*=/i.test(part));
  // A header value that does not parse counts as no header.
  if (!type || (boundary && !boundary.split('=')[1].trim())) return REFUSED_TYPE.header;
  if (!/^multipart\/mixed$/i.test(type)) return REFUSED_TYPE.type;
  return boundary ? null : REFUSED_TYPE.boundary;
}

function boundaryOf(contentType, refuse = () => invalid('Batch boundary is missing or invalid.')) {
  // The boundary may follow other parameters and have spaces around its = (live cov6-writes
  // writes.r6-batch-boundary-parameter-forms, .spaces).
  const match = /^multipart\/mixed\s*;(?:[^;]*;)*?\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s"]+))/i.exec(contentType ?? '');
  if (!match) throw refuse();
  return match[1] ?? match[2];
}

// A change set whose media type names no boundary (live cov5-cross cross.batch-changeset-without-boundary).
const changesetWithoutBoundary = () =>
  invalid(
    "The content type 'multipart/mixed' specifies a batch payload; however, the payload either does not include a batch boundary or includes more than one boundary. In OData, batch payload content types must specify exactly one batch boundary in the 'boundary' parameter of the content type.",
    URL_CODE,
  );

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
// A line that reads as the delimiter of another multipart body (RFC 2046 bchars, optional close). Its text is never executed.
const FOREIGN_DELIMITER = /(^|\r?\n)--[0-9A-Za-z'()+_,\-./:=? ]+(?:\t[ \t]*)?(?=\r?\n|$)/;

// Match delimiter lines with LF or CRLF independently at each end. Preserve line breaks inside the payload.
// A longer boundary that starts with this one is content, not a delimiter. Returns the text after each delimiter line.
// Only payload items that use the batch identifier are executed; a batch with none succeeds with nothing run.
function sections(text, boundary) {
  const framed = `\n${text}`;
  const delimiter = new RegExp(String.raw`\r?\n--${escapeRegExp(boundary)}(--)?[ \t]*(?=\r?\n|$)`, 'g');
  const found = [...framed.matchAll(delimiter)];
  // An empty body and a body framed only by another boundary, a longer one that starts with this one included, run nothing
  // and the batch answers 200 (live cov6-cross cross.batch-boundary-mismatch, .empty-body and .prefix-boundary).
  if (found.length === 0) {
    if (!text.length || framed.includes('\n--')) return [];
    throw invalid(FRAME_ERROR);
  }
  const out = [];
  for (let i = 0; i < found.length - 1; i++) {
    if (found[i][1]) return out; // closing delimiter; epilogue ignored
    const end = found[i].index + found[i][0].length;
    out.push(framed.slice(end + (framed[end] === '\r' ? 2 : 1), found[i + 1].index));
  }
  const last = found.at(-1);
  if (last[1]) return out;
  // Without a closing delimiter the last part runs to the end of the body (live cov-writes writes.batch-no-closing-delimiter).
  const end = last.index + last[0].length;
  const rest = framed.slice(end + (framed[end] === '\r' ? 2 : 1)).replace(/\r?\n$/, '');
  // A body that ends after an opening delimiter holds no part (live cov6-cross cross.batch-boundary-mismatch.opening-only).
  if (rest) out.push(rest);
  return out;
}

// A foreign delimiter after a JSON payload must not become part of the operation.
const withoutForeignParts = (text) => {
  const cut = FOREIGN_DELIMITER.exec(text);
  return cut ? text.slice(0, cut.index) : text;
};

// MIME framing uses one code unit per byte. Decode only the textual fields and payloads as UTF-8.
const utf8 = (text) => Buffer.from(text, 'latin1').toString('utf8');

// Reads "Name: value" lines up to the first blank line (CRLF or LF); returns lowercased headers and the rest.
function readHeaders(text) {
  const headers = {};
  let i = 0;
  while (i < text.length) {
    let end = text.indexOf('\n', i);
    if (end < 0) end = text.length;
    const line = utf8(text.slice(i, end)).replace(/\r$/, '');
    i = end + 1;
    if (line === '') return { headers, rest: text.slice(i) };
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { headers, rest: '' };
}

// Keep upload bodies opaque until the file endpoint validates their media type. A file can contain
// JSON annotations or lines that look like foreign delimiters. Neither is an operation in the batch.
function filePayload(method, url, headers) {
  if (/^(?:application\/octet-stream\b|image\/)/i.test(headers['content-type'] ?? '')) return true;
  if (method !== 'PATCH') return false;
  const query = url.indexOf('?');
  const path = query < 0 ? url : url.slice(0, query);
  if (!/(?:\)|^\$[^/?#]+)\/[^/?#]+$/.test(path)) return false;
  if (headers['x-ms-file-name'] !== undefined || headers['content-range'] !== undefined) return true;
  if (query < 0) return false;
  const params = new URLSearchParams(url.slice(query + 1));
  return params.has('x-ms-file-name') || params.has('sessiontoken');
}

// Parses one embedded HTTP request: request line, headers, then the raw body.
// The batch reader resolves a part URL against the service root (a path against the origin) before .NET Uri takes it, so the
// limit counts the resolved URL (live cov6-cross cross.batch-part-url-uri-limit-edge: a relative URL of 65,519 characters is
// refused), and refuses a resolved URL of 0xFFF0 characters itself (cov7-cross cross.batch-part-url-resolved-limit-edge.65468
// and .path.65483, both 65,520 once resolved).
function resolvedLength(url, base) {
  if (!base || /^[a-z][a-z0-9+.-]*:/i.test(url)) return url.length;
  return (url.startsWith('/') ? new URL(base).origin.length : base.length) + url.length;
}

// A part's Content-Length bounds the body its reader takes: a shorter one cuts the body (the cut JSON is then refused as an
// unreadable stream, live cov8-cross cross.batch-part-inner-content-length-mismatch), a longer one than the part holds fails the
// whole batch (.longer; that length also ran past the end of the batch, so which of the two bounds applies is not separated).
// An exact one, as Microsoft Learn's samples send it, reads the body as it is (cross.batch-documented-part-forms).
function declaredBody(raw, declared) {
  if (declared === undefined || !/^\d+$/.test(declared)) return raw;
  const length = Number(declared);
  if (length > raw.replace(/\r?\n$/, '').length) throw invalid(READ_WITH_LENGTH, URL_CODE);
  return raw.slice(0, length);
}

function httpRequest(text, base) {
  const end = text.indexOf('\n');
  const start = utf8(end < 0 ? text : text.slice(0, end))
    .replace(/\r$/, '')
    .trim();
  // A raw OData expression can contain spaces. Only the final version token ends the request target.
  const match = /^([A-Za-z]+)[ \t]+(\S[^\r\n\t]*)[ \t]HTTP\/1\.\d$/.exec(start);
  if (!match)
    throw invalid(
      `The request line '${start}' is invalid. The request line at the start of each operation must be of the format 'HttpMethod RequestUrl HttpVersion'.`,
      URL_CODE,
    );
  const method = match[1].toUpperCase();
  if (!['GET', 'DELETE', 'PUT', 'POST', 'PATCH'].includes(method))
    throw invalid(
      `The string '${match[1]}' cannot be converted into a supported HTTP method. The only supported HTTP methods are GET, DELETE, PUT, POST and PATCH.`,
      URL_CODE,
    );
  const { headers, rest: raw } = readHeaders(end < 0 ? '' : text.slice(end + 1));
  const url = match[2].trimEnd().replaceAll(' ', '%20');
  if (resolvedLength(url, base) >= MAX_URL) throw invalid(URL_TOO_LONG, URL_CODE);
  const rest = declaredBody(raw, headers['content-length']);
  const body = filePayload(method, url, headers)
    ? Buffer.from(rest, 'latin1')
    : utf8(withoutForeignParts(rest)) || undefined;
  // A part with no headers answers its error as streaming JSON (live cov5-cross
  // cross.batch-total-over-1000-within-part-limits.control: a header-less DELETE's 404).
  return { method, url, headers, body, ...(Object.keys(headers).length === 0 ? { bare: true } : {}) };
}

function duplicateId(id) {
  return invalid(
    `The content ID '${id}' was found more than once in the same change set or same batch request. Content IDs have to be unique across all operations of a change set for OData V4.0 and have to be unique across all operations in the whole batch request for OData V4.01.`,
    URL_CODE,
  );
}

// The batch reader validates URL references before executing any operation. Bind values are resolved later.
function validateReference(url, dependencies) {
  if (!url.startsWith('$')) return;
  // Dataverse v9.2 includes an attached query in the first segment when checking dependencies, even for $1?$select=name.
  const id = url.slice(1).split('/', 1)[0];
  if (dependencies?.has(id)) return;
  throw invalid(
    `Request Id reference [${id}] in Uri [${url}] is not found in effective depends-on-Ids [${dependencies ? [...dependencies].join(',') : 'null'}] of the request.`,
    URL_CODE,
  );
}

// A section is either a changeset (multipart/mixed) or a request, optionally preceded by MIME headers.
function parseSection(section, ids, base) {
  const mime = /^[A-Za-z][\w-]*:/.test(section) ? readHeaders(section) : { headers: {}, rest: section };
  const type = mime.headers['content-type'] ?? '';
  if (/^multipart\/mixed/i.test(type)) {
    if (ids) throw invalid('Nested change sets in a batch payload are not supported.', URL_CODE);
    const boundary = boundaryOf(type, changesetWithoutBoundary);
    const members = new Set();
    return {
      kind: 'changeset',
      boundary,
      requests: sections(mime.rest, boundary).map((s) => parseSection(s, members, base)),
    };
  }
  const request = httpRequest(mime.rest, base);
  const contentId = mime.headers['content-id'];
  if (ids) {
    if (request.method === 'GET')
      throw invalid(
        "An invalid HTTP method 'GET' was detected for a request in a change set. Requests in change sets only support the HTTP methods 'POST', 'PUT', 'DELETE', and 'PATCH'.",
        URL_CODE,
      );
    if (!contentId)
      throw invalid(
        "The header with name 'Content-ID' was not present in the header collection of the batch operation.",
        URL_CODE,
      );
    if (contentId.includes('\r')) throw invalid(FRAME_ERROR);
    if (ids.has(contentId)) throw duplicateId(contentId);
    validateReference(request.url, ids);
    ids.add(contentId);
  }
  return { kind: 'request', ...(contentId ? { contentId } : {}), ...request };
}

const unexpectedNode = (node) =>
  unreadableJson(
    `An unexpected '${node}' node was found when reading from the JSON reader. A 'PrimitiveValue' node was expected.`,
  );

// An item is an object with its method and URL.
function assertItemObject(item) {
  // An item that is no object, or lacks its method or URL, is refused as the reader reads it (live cov2-writes
  // writes.json-batch-item-without-method, .no-url and .number).
  if (!item || typeof item !== 'object' || Array.isArray(item))
    throw unreadableJson(
      `An unexpected '${Array.isArray(item) ? 'StartArray' : 'PrimitiveValue'}' node was found when reading from the JSON reader. A 'StartObject' node was expected.`,
    );
  for (const [property, name] of [
    ['method', 'METHOD'],
    ['url', 'URL'],
  ])
    if (item[property] == null) throw unreadableJson(`Request property [${name}] is required but is missing.`);
}
// The method and URL of an item are read as quoted text.
function assertQuotedValues(item) {
  // A number or a boolean is read as text and refused, a boolean in .NET's casing (live cov5-cross
  // cross.json-batch-method-not-text and -url-not-text, cov6-cross cross.json-batch-method-boolean-or-array and .url-boolean).
  for (const value of [item.method, item.url]) {
    if (typeof value === 'number')
      throw unreadableJson(`Cannot read the value '${value}' as a quoted JSON string value.`);
    if (typeof value === 'boolean')
      throw unreadableJson(`Cannot read the value '${value ? 'True' : 'False'}' as a quoted JSON string value.`);
  }
}
// The method and URL of an item are no array or object node.
function assertNoNodes(item) {
  // An array is a node the reader did not expect (live cov6-cross ...method-array and .url-array).
  for (const value of [item.method, item.url]) if (Array.isArray(value)) throw unexpectedNode('StartArray');
  // An object is read as a node the reader did not expect (live cov5-writes writes.r5-json-batch-method-not-string.url-object).
  for (const value of [item.method, item.url])
    if (value && typeof value === 'object' && !Array.isArray(value)) throw unexpectedNode('StartObject');
}
// JSON requests keep their submitted order. dependsOn may name earlier operations or a completed atomic group.
function jsonItem(item) {
  assertItemObject(item);
  assertQuotedValues(item);
  assertNoNodes(item);
  if (typeof item.method !== 'string' || typeof item.url !== 'string') throw invalid(JSON_BATCH);
  const headers = {};
  for (const [name, value] of Object.entries(item.headers ?? {})) headers[name.toLowerCase()] = String(value);
  const body = item.body ?? undefined;
  return {
    kind: 'request',
    method: item.method.toUpperCase(),
    url: item.url,
    streaming: Object.keys(headers).length === 0,
    headers,
    body: body === undefined || typeof body === 'string' ? body : stringifyExactJson(body),
    ...(item.id !== undefined ? { refId: String(item.id) } : {}),
  };
}

function validateJsonItem(item, id, seen) {
  if (id !== undefined && seen.has(id)) throw duplicateId(id);
  const dependencies = item.dependsOn == null ? null : new Set([item.dependsOn].flat().map(String));
  for (const dependency of dependencies ?? []) {
    if (!seen.has(dependency))
      throw invalid(
        `The dependsOn Id: [${dependency}] in request [${id}] is not matching any of the request Id and atomic group Id seen so far. Forward reference is not allowed.`,
        URL_CODE,
      );
  }
  validateReference(item.url, dependencies);
  if (id !== undefined) seen.add(id);
}

const notAnArray = (value) =>
  `An unexpected '${value !== null && typeof value === 'object' ? 'StartObject' : 'PrimitiveValue'}' node was found when reading from the JSON reader. A 'StartArray' node was expected.`;

function jsonRequests(rawBody) {
  const text = (Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '')).replace(/^\uFEFF/, '');
  let payload;
  try {
    const { root, trailing } = readODataJson(text);
    if (root?.type !== 'object')
      throw new ODataJsonError(
        `An unexpected '${nodeName(root)}' node was found when reading from the JSON reader. A 'StartObject' node was expected.`,
      );
    payload = nodeValue(root);
    if (trailing && payload.requests !== undefined) throw multipleRoots();
  } catch (error) {
    if (!(error instanceof ODataJsonError)) throw error;
    throw unreadableJson(error.message);
  }
  if (payload.requests === undefined)
    throw unreadableJson(
      "JsonLight batch format requires top level property name 'requests' or 'response' but it is missing.",
    );
  // requests that is no array is refused as the reader meets it (live cov2-writes writes.json-batch-requests-not-array).
  if (!Array.isArray(payload.requests)) throw unreadableJson(notAnArray(payload.requests));
  return payload.requests;
}

function appendGroupMember(changeset, item, request) {
  // The native JSON-to-multipart conversion fails before dispatch if a group member omits headers.
  if (item.headers == null)
    throw Object.assign(invalid('Object reference not set to an instance of an object.', '0x0'), { status: 500 });
  if (request.refId !== undefined) {
    // A line break would be written into the Content-ID header of the answer: refused on purpose, though the live service
    // echoes a bare line feed (deliberate difference: cov5-writes writes.r5-json-batch-method-not-string.group-id-newline).
    if (/[\r\n]/.test(request.refId)) throw invalid(JSON_BATCH);
    request.contentId = request.refId;
  }
  changeset.requests.push(request);
}

function parseJsonBatch(rawBody) {
  const parts = [];
  const seen = new Set();
  let open = null;
  for (const item of jsonRequests(rawBody)) {
    const request = jsonItem(item);
    const group = item.atomicityGroup == null ? null : String(item.atomicityGroup);
    if (open && open.group !== group) {
      seen.add(open.group);
      open = null;
    }
    validateJsonItem(item, request.refId, seen);
    if (group === null) {
      parts.push(request);
      continue;
    }
    if (!open) {
      if (seen.has(group))
        throw invalid(
          `Message with id [${request.refId}] is positioned incorrectly: all messages of same groupId [${group}] must be adjacent.`,
          URL_CODE,
        );
      open = { group, changeset: { kind: 'changeset', requests: [] } };
      parts.push(open.changeset);
    }
    appendGroupMember(open.changeset, item, request);
  }
  return parts;
}

export function parseBatch(contentType, rawBody, { base } = {}) {
  const checked = (parsed) => {
    if (parsed.parts.length > MAX_REQUESTS)
      throw unreadableJson(
        `The current batch message contains too many parts. A maximum number of '${MAX_REQUESTS}' query operations and change sets are allowed in a batch message.`,
      );
    // A change set over the limit is refused by the reader before the batch is counted (live cov2-writes
    // writes.batch-changeset-over-1000).
    if (parsed.parts.some((part) => part.kind === 'changeset' && part.requests.length > MAX_REQUESTS))
      throw unreadableJson(
        `The current change set contains too many operations. A maximum number of '${MAX_REQUESTS}' operations are allowed in a change set.`,
      );
    const count = parsed.parts.reduce((n, part) => n + (part.kind === 'changeset' ? part.requests.length : 1), 0);
    // Operations of every change set count against the batch limit (live cov5-cross
    // cross.batch-total-over-1000-within-part-limits: a change set of 1,000 and one read).
    if (count > MAX_REQUESTS)
      throw unreadableJson(
        `The current batch message contains too many parts. Only batch messages with a maximum number of '${MAX_REQUESTS}' query operations, including changeset operations, are allowed.`,
      );
    return parsed;
  };
  if (/^application\/json/i.test(contentType ?? ''))
    return checked({ boundary: null, json: true, parts: parseJsonBatch(rawBody) });
  const bytes = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''));
  const text = bytes.toString('latin1');
  const boundary = boundaryOf(contentType);
  try {
    return checked({ boundary, parts: sections(text, boundary).map((s) => parseSection(s, undefined, base)) });
  } catch (error) {
    // A multipart batch the reader refuses as a whole answers with the batch's own streaming media type; a JSON batch does not.
    if (error?.details?.innerCode === URL_CODE) error.details.contentType = JSON_TYPE;
    throw error;
  }
}

const headerOf = (headers, name) => Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
const pathOf = (url) => url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '');
const badReference = (contentId, requestId) => ({
  status: 400,
  headers: { REQ_ID: requestId, 'X-Content-Type-Options': 'nosniff' },
  body: {
    error: {
      code: URL_CODE,
      message: `Content-ID Reference: '$${contentId}' does not exist in the batch context`,
    },
  },
});

// Tracing (D-R3-8): with context.traces a batch is one `batch` span, each changeset a `changeset` span and each request a
// `part` span under it; a part's error answer is its span's error, and a rolled-back changeset ends `error` with
// `rolledBack: true` on it and on the parts that ran before the failure. Without traces nothing is opened.
// The error a part answer names: the dispatch's own failure member, else the error member of an object body.
const partError = (response) =>
  response.failure ?? (response.body && typeof response.body === 'object' ? response.body.error : null) ?? {};

async function execute(request, context, refs) {
  const { traces } = context;
  if (!traces) return executeRequest(request, context, refs);
  const span = traces.start({
    kind: 'part',
    name: `${request.method} ${pathOf(request.url).split('?')[0]}`,
    module: 'dataverse',
    operation: request.method,
    attributes: {
      method: request.method,
      contentId: request.contentId ?? request.refId,
      requestQuery: urlQuery(request.url, { full: storesValues(traces) }) ?? undefined,
    },
    input: () => ({ url: request.url, headers: request.headers, body: request.body }),
  });
  context.parts?.push(span);
  try {
    const response = await traces.run(span, () => executeRequest(request, context, refs));
    span.set({ statusCode: response.status });
    recordHttpError(span, response.status, partError(response));
    span.output(() => ({ status: response.status, body: response.body }));
    span.end();
    return response;
  } catch (error) {
    span.fail(error);
    throw error;
  }
}

// Runs one request. $n references resolve against entities created earlier in the same changeset.
// Relative URLs (JSON batches: "WhoAmI") resolve against the service root, which is base; absolute paths against origin.
async function executeRequest(request, { dispatch, origin, base, requestId }, refs) {
  let url = request.url;
  const head = /^\$([^/?]+)/.exec(url);
  if (head) {
    const target = refs.get(head[1]);
    if (!target)
      return {
        status: 404,
        body: { error: { code: URL_CODE, message: `Resource not found for the segment '${head[0]}'.` } },
      };
    url = target + url.slice(head[0].length);
  }
  if (url.length > MAX_URL) {
    return { status: 400, body: { error: { code: URL_CODE, message: URL_TOO_LONG } } };
  }
  let body = request.body;
  if (typeof body === 'string') {
    let missing;
    body = body.replace(REFERENCE, (match, prefix, contentId) => {
      const target = refs.get(contentId);
      if (!target) {
        missing ??= contentId;
        return match;
      }
      return `${prefix}"${target}"`;
    });
    if (missing !== undefined) return badReference(missing, requestId);
  }
  try {
    return await dispatch({
      method: request.method,
      url: new URL(url, base ?? origin).href,
      headers: request.headers,
      body,
    });
  } catch (error) {
    return {
      status: error.status ?? 500,
      body: { error: { code: error.code ?? 'InternalError', message: error.message } },
    };
  }
}

// A created entity is referenced as $<Content-ID>, or $<id> for a JSON batch item.
const remember = (refs, request, response) => {
  const key = request.contentId ?? request.refId;
  const entity = headerOf(response.headers, 'odata-entityid');
  if (key && entity) refs.set(key, entity);
};

async function runChangeset(changeset, context, number = 1) {
  const { traces } = context;
  if (!traces) return changesetRun(changeset, context);
  const span = traces.start({
    kind: 'changeset',
    name: `changeset ${number}`,
    module: 'dataverse',
    operation: 'changeset',
    attributes: { requests: changeset.requests.length, boundary: changeset.boundary ?? undefined },
  });
  const parts = [];
  try {
    const outcome = await traces.run(span, () => changesetRun(changeset, { ...context, parts }));
    if (outcome.failure) {
      // The parts that ran before the failure (the failing one is the last) were rolled back with it.
      for (const part of parts.slice(0, -1)) part.set({ rolledBack: true });
      span.set({
        rolledBack: true,
        failedContentId: outcome.failure.request.contentId ?? outcome.failure.request.refId,
      });
      recordHttpError(span, outcome.failure.response.status, partError(outcome.failure.response));
      span.setStatus('error');
    }
    span.end();
    return outcome;
  } catch (error) {
    span.fail(error);
    throw error;
  }
}

async function changesetRun(changeset, context) {
  const responses = [];
  const refs = new Map();
  const run = async () => {
    // It can run again, after a wait for a row (dispatch.transaction).
    responses.length = 0;
    refs.clear();
    for (const request of changeset.requests) {
      const response = await execute(request, context, refs);
      responses.push({ request, response });
      if (response.status >= 400) throw ROLLBACK;
      remember(refs, request, response);
    }
  };
  try {
    // ponytail: without a dispatch.transaction hook, writes made before a failing changeset item persist.
    if (context.dispatch.transaction) await context.dispatch.transaction(run, { requests: changeset.requests.length });
    else await run();
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
  const failure = responses.find(({ response }) => response.status >= 400);
  return { responses, failure };
}

const mimeLines = (contentId) => [
  'Content-Type: application/http',
  'Content-Transfer-Encoding: binary',
  ...(contentId ? [`Content-ID: ${contentId}`] : []),
];

// Keep text-only batch responses as strings. Binary parts must survive every level of MIME framing.
function joinParts(...chunks) {
  if (!chunks.some((chunk) => Buffer.isBuffer(chunk))) return chunks.join('');
  return Buffer.concat(chunks.map((chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))));
}

const partOf = (boundary, mime, ...content) => {
  const headers = mime.map((line) => `${line}\r\n`).join('');
  return joinParts(`--${boundary}\r\n${headers}\r\n`, ...content, '\r\n');
};

// Envelope headers that a top-level answer carries but a native batch part does not: the service request ids and dop
// hint, expires, Allow, Public, the transport headers and CORS. REQ_ID is not here: the dispatch supplies it on entity-engine errors only.
const PART_ENVELOPE =
  /^(x-ms-|expires$|allow$|public$|strict-transport-security$|access-control-|connection$|keep-alive$|set-cookie$)/i;
// A JSON batch item with no headers, and a multipart one's error, default to streaming; other items to minimal JSON.
const PART_JSON_TYPE = 'application/json; odata.metadata=minimal';

// The upload handshake has no body. Only its transfer headers survive inside the MIME part.
function copyUploadHeaders(headers, set) {
  for (const name of UPLOAD_HEADERS) if (headers[name] != null) set(name, headers[name]);
}

function copyPartHeaders(response, set) {
  if (response.chunkedUpload) return copyUploadHeaders(response.headers, set);
  // A native error part carries no Cache-Control; the no-cache pair is for reads.
  for (const [name, value] of Object.entries(response.headers ?? {})) copyPartHeader(response, set, name, value);
}
// One header of a part's answer, as the MIME body writes it.
function copyPartHeader(response, set, name, value) {
  if (value === undefined || value === null) return;
  const fileHeader =
    Buffer.isBuffer(response.body) &&
    /^(?:x-ms-(?:file-size|file-name|chunk-size)|access-control-expose-headers)$/i.test(name);
  if (PART_ENVELOPE.test(name) && !fileHeader) return;
  if (response.status >= 400 && /^cache-control$/i.test(name)) return;
  // Inside a MIME body the exposed names are a list without blanks; a file name given as its bytes is text again.
  if (/^access-control-expose-headers$/i.test(name)) set(name, String(value).replace(/,\s+/g, ','));
  else set(name, /^x-ms-file-name$/i.test(name) ? utf8(String(value)) : value);
}

function addSuccessfulPartHeaders(headers, set, kept) {
  // Native answers each successful part with nosniff. An entity read (one with an ETag) also carries the no-cache pair.
  if (headers.has('etag')) {
    if (!headers.has('cache-control')) set('Cache-Control', 'no-cache');
    if (!headers.has('pragma')) set('Pragma', 'no-cache');
  }
  if (!kept && !headers.has('x-content-type-options')) set('X-Content-Type-Options', 'nosniff');
}

// Header order and casing are part of the bytes inside the MIME body.
const WRITE_HEADERS = ['OData-Version', 'Location', 'OData-EntityId', 'X-Content-Type-Options'];
const UPLOAD_HEADERS = [
  'OData-Version',
  'Location',
  'Accept-Ranges',
  'x-ms-chunk-size',
  'Access-Control-Expose-Headers',
  'X-Content-Type-Options',
];
const BODY_HEADERS = [
  'x-ms-file-size',
  'x-ms-file-name',
  'x-ms-chunk-size',
  'mimetype',
  'Access-Control-Expose-Headers',
  'REQ_ID',
  'Preference-Applied',
  'ETag',
  'Cache-Control',
  'Pragma',
  'X-Content-Type-Options',
  'Content-Type',
  'OData-Version',
];
function partHeaders(response, streaming, content) {
  const headers = new Map();
  const set = (name, value) => headers.set(name.toLowerCase(), [name, String(value)]);
  copyPartHeaders(response, set);
  const binary = Buffer.isBuffer(content);
  const type = headers.get('content-type')?.[1];
  // An image answers with its own media type, but a part of a batch names every file as a byte stream.
  if (binary && (!type || /^image\//i.test(type))) set('Content-Type', 'application/octet-stream');
  else if (content && (!type || type === PART_JSON_TYPE)) set('Content-Type', streaming ? JSON_TYPE : PART_JSON_TYPE);
  // A kept table definition answers without the service's own headers (dataverse-definition-reads.mjs), and so does a
  // part the Web API front end answers itself (`frontEnd`, live cov7-cross cross.batch-part-soap-or-discovery-url).
  if (
    !response.kept &&
    !response.frontEnd &&
    !headers.has('odata-version') &&
    !(binary && response.status === 200 && headers.has('x-ms-file-size'))
  )
    set('OData-Version', '4.0');
  if (response.status < 400) addSuccessfulPartHeaders(headers, set, response.kept);
  const entity = headers.get('odata-entityid')?.[1];
  if (response.status === 204 && entity && !headers.has('location')) set('Location', entity);
  return headers;
}

// A collection names the applied preferences last, as a plain comma list. So does a read that names only its annotations
// (live cov5-cross cross.batch-part-accept-metadata-and-maxversion); return=representation comes first (live earlier
// batch1797348023206.033).
const COLLECTION_HEADERS = [...BODY_HEADERS.filter((name) => name !== 'Preference-Applied'), 'Preference-Applied'];
const isCollection = (response) => response.collection === true;
const appliedLast = (headers) => /^(?!.*\breturn=)/.test(headers.get('preference-applied')?.[1] ?? 'return=');
function headerOrder(response, headers) {
  if (response.chunkedUpload) return UPLOAD_HEADERS;
  if (isCollection(response)) return COLLECTION_HEADERS;
  if (response.status === 204) return WRITE_HEADERS;
  return appliedLast(headers) ? COLLECTION_HEADERS : BODY_HEADERS;
}

function httpPart(boundary, request, response, contentId) {
  const streaming = request.streaming === true || (request.bare === true && response.status >= 400);
  const body = response.body ?? '';
  const content = Buffer.isBuffer(body) || typeof body === 'string' ? body : stringifyExactJson(body);
  const headers = partHeaders(response, streaming, content);
  const applied = isCollection(response) && headers.get('preference-applied');
  if (applied) applied[1] = applied[1].replaceAll(', ', ',');
  const lines = [`HTTP/1.1 ${response.status} ${reasonPhrase(response.status)}`];
  for (const name of headerOrder(response, headers)) {
    const key = name.toLowerCase();
    if (headers.has(key)) {
      lines.push(`${name}: ${headers.get(key)[1]}`);
      headers.delete(key);
    }
  }
  for (const [name, value] of headers.values()) lines.push(`${name}: ${value}`);
  return partOf(boundary, mimeLines(contentId), `${lines.join('\r\n')}\r\n\r\n`, content);
}

function changesetPart(boundary, responses) {
  const inner = `changesetresponse_${randomUUID()}`;
  const parts = responses.map(({ request, response }) => httpPart(inner, request, response, request.contentId));
  return partOf(boundary, [`Content-Type: multipart/mixed; boundary=${inner}`], ...parts, `--${inner}--`);
}

function result(boundary, status, blocks) {
  // Native: a failed batch answers nosniff on the outer response too.
  const nosniff = status >= 400 ? { 'x-content-type-options': 'nosniff' } : {};
  return {
    status,
    headers: { 'content-type': `multipart/mixed; boundary=${boundary}`, 'OData-Version': '4.0', ...nosniff },
    body: joinParts(...blocks, `--${boundary}--\r\n`),
  };
}

// traces: the trace store when the batch is traced (its level on), else null. A failed batch result carries a non-enumerable
// `failure` ({ code, message } of the failing part) for the caller's root span, and every result a non-enumerable `failures`:
// { index, method, url, status, error } of each request that failed, by its place among batchRequests.
export async function executeBatch(
  parsed,
  { dispatch, origin, base, requestId, continueOnError = false, traces = null } = {},
) {
  if (!traces?.enabled) return runBatch(parsed, { dispatch, origin, base, requestId, traces: null }, continueOnError);
  const changesets = parsed.parts.filter((part) => part.kind === 'changeset');
  const span = traces.start({
    kind: 'batch',
    name: '$batch',
    module: 'dataverse',
    operation: 'batch',
    attributes: {
      parts: parsed.parts.length,
      changesets: changesets.length,
      requests: parsed.parts.length - changesets.length + changesets.reduce((n, part) => n + part.requests.length, 0),
      json: parsed.json === true,
      continueOnError: continueOnError === true,
    },
  });
  try {
    const answer = await traces.run(span, () =>
      runBatch(parsed, { dispatch, origin, base, requestId, traces }, continueOnError),
    );
    span.set({ statusCode: answer.status });
    recordHttpError(span, answer.status, answer.failure ?? {});
    span.end();
    return answer;
  } catch (error) {
    span.fail(error);
    throw error;
  }
}

// A failed changeset answers with the failing response alone (rollback); a complete one with all of its responses.
const changesetAnswers = (failure, responses) => (failure ? [failure] : responses);

async function runBatch(parsed, context, continueOnError) {
  const boundary = `batchresponse_${randomUUID()}`;
  let changesetNumber = 0;
  const blocks = [];
  const failures = [];
  // The place of the running part among batchRequests.
  let index = 0;
  const answered = (status, failed) => {
    const answer = Object.defineProperty(result(boundary, status, blocks), 'failures', { value: failures });
    return failed
      ? Object.defineProperty(answer, 'failure', { value: { status: failed.status, ...partError(failed) } })
      : answer;
  };
  const note = (at, { method, url }, response) =>
    failures.push({ index: at, method, url, status: response.status, error: partError(response) });
  // The answer of a part that failed, or null.
  const runRequest = async (part) => {
    const response = await execute(part, context, new Map());
    // Native echoes Content-ID only inside a changeset: a top-level part answers without one.
    blocks.push(httpPart(boundary, part, response));
    if (response.status < 400) return null;
    note(index, part, response);
    return response;
  };
  const runSet = async (part) => {
    const { responses, failure } = await runChangeset(part, context, ++changesetNumber);
    // A failed changeset answers as a changeset part holding only the failing response (rollback), Content-ID kept.
    blocks.push(changesetPart(boundary, changesetAnswers(failure, responses)));
    if (!failure) return null;
    note(index + responses.indexOf(failure), failure.request, failure.response);
    return failure.response;
  };
  // Without continue-on-error the batch stops at the first failing part and keeps the parts that already ran, as natively.
  for (const part of parsed.parts) {
    const failed = await (part.kind === 'request' ? runRequest(part) : runSet(part));
    if (failed && !continueOnError) return answered(failed.status, failed);
    index += part.requests?.length ?? 1;
  }
  return answered(200);
}
