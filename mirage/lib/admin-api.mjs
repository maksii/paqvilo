// What every /_sim/api request of both hosts passes before a handler sees it, and the shape of its refusals.
import { openApiDocument } from './admin-openapi.mjs';
import { sameToken } from './admin-origin.mjs';
import { allowedMethods, hostRoutes, matchRoute, needsToken, queryParameters } from './admin-routes.mjs';
import { parseExactJson } from './exact-numeric.mjs';
import { adminEndpointNotFound, mirrorHead, queryFlag } from './runtime-admin.mjs';
import { requestChunks } from './http-body.mjs';
import { expectedKeys } from './close-matches.mjs';

const API = /^\/(?:_sim|__sim)\/api(?=\/|$)/;
const OPENAPI = /^\/(?:_sim|__sim)\/(?:api\/)?openapi\.json$/;
const JSON_CONTENT = /^application\/json\s*(?:;|$)/i;

const GENERIC_CODES = {
  400: 'InvalidRequest',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'NotFound',
  405: 'MethodNotAllowed',
  409: 'Conflict',
  413: 'PayloadTooLarge',
  415: 'UnsupportedMediaType',
  501: 'NotImplemented',
  503: 'ServiceUnavailable',
};
// Codes that only say "refused" or "failed": the status names the reason better.
const UNSPECIFIC = new Set(['Error', 'INVALID_REQUEST', 'RuntimeError', 'RuntimeRequestInvalid', 'SIMULATOR_ERROR']);
const genericCode = (status) => GENERIC_CODES[status] ?? (status < 500 ? 'InvalidRequest' : 'InternalError');

// The PascalCase code an administration answer carries for an error's own code and status.
function adminErrorCode(code, status) {
  // Node's system and argument codes (ENOENT, ERR_INVALID_URL) name no refusal of this API.
  if (typeof code !== 'string' || !code || UNSPECIFIC.has(code) || /^(?:E[A-Z]+|ERR_\w+)$/.test(code))
    return genericCode(status);
  if (!/^[A-Z][A-Z\d]*(?:_[A-Z\d]+)*$/.test(code)) return code;
  return code
    .split('_')
    .map((word) => word[0] + word.slice(1).toLowerCase())
    .join('');
}

/** Whether a request is for the administration API, whose refusals are all JSON. */
export const isAdminApi = (req) => {
  const [path] = String(req.url ?? '').split('?');
  return API.test(path) || OPENAPI.test(path);
};

/** The error code of an answer to `req`: one casing for the administration API, `code` unchanged for any other path. */
export const answerCode = (req, code, status = 500) => (isAdminApi(req) ? adminErrorCode(code, status) : code);

/**
 * The error of a refused administration request with the code its answer carries, so the answer, the trace root and the
 * audit entry agree. A failure (500 and above) keeps its own code there: only its answer is translated.
 */
export function adminRefusal(error, req) {
  const status = error?.status ?? error?.statusCode;
  if (error instanceof Error && status >= 400 && status < 500) error.code = answerCode(req, error.code, status);
  return error;
}

/** A listener's refusal (admin-origin.mjs) with the code the administration API answers. */
export const adminVerdict = (verdict, req) =>
  verdict.code ? { ...verdict, code: answerCode(req, verdict.code, verdict.status) } : verdict;

const refuse = (status, message, details = {}) =>
  Object.assign(new Error(message), { status, code: genericCode(status), ...details });

function checkQuery(method, operation, params) {
  const known = new Set(queryParameters(operation).map(({ name }) => name));
  for (const name of params.keys())
    if (!known.has(name) && !(operation.aliases && name.startsWith('@')))
      throw refuse(400, `Unknown query parameter ${JSON.stringify(name)}${expectedKeys(known)}.`, {
        code: 'InvalidQueryParameter',
        parameter: name,
      });
  // The flags of a write only shape its answer, so a wrong one is refused before anything changes.
  if (method !== 'GET')
    for (const { name, type } of queryParameters(operation)) if (type === 'boolean') queryFlag(params, name);
}

const hasBody = (req) => Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] != null;
/** Whether a write brings a body that its handler never reads, so the gate reads it. */
const unreadBody = (req, operation) => req.method !== 'GET' && !operation.body && !operation.readsBody && hasBody(req);

const MAX_BODY = 8 * 1024 * 1024;
/** The JSON object of an administration request, read on both hosts as their handlers read one: no body is {}. */
export async function readAdminBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of requestChunks(req)) {
    size += chunk.length;
    if (size > MAX_BODY) throw refuse(413, 'Request body exceeds 8 MiB.');
    chunks.push(chunk);
  }
  if (!size) return {};
  let value;
  try {
    value = parseExactJson(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw refuse(400, 'Request body must be valid JSON.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw refuse(400, 'Request body must be a JSON object.');
  return value;
}

/**
 * The gate of one host: `admit(req, res, url)` reads a HEAD as its GET, answers the OpenAPI document at both of its
 * addresses (true), lets a known route with an accepted method, query and body type through (false), and throws the 404,
 * 405 (with `Allow`), 415 or 400 refusal of any other administration request. A query parameter that the registry does
 * not list for the operation is refused before the handler runs. A body sent to an operation that takes none must still
 * be a JSON object (400, or 413 over 8 MiB): the gate reads it, since its handler does not. `tokens()` lists the
 * administration tokens a write may carry: one without them is left to the handler, which refuses it (403) before
 * anything is said about its body. Paths outside /_sim/api are not its concern.
 */
export function createAdminApi({ host, version, json, tokens, localAccounts = false }) {
  const routes = hostRoutes(host, { localAccounts });
  const admit = async (req, res, url) => {
    const document = OPENAPI.test(url.pathname);
    const prefix = API.exec(url.pathname);
    if (!prefix && !document) return false;
    mirrorHead(req);
    // Both addresses of the document are the one route of the registry.
    const route = matchRoute(routes, document ? '/openapi.json' : url.pathname.slice(prefix[0].length));
    if (!route) throw adminEndpointNotFound();
    // A signed callback URL accepts what its trigger accepts: the flow routes check it.
    if (route.methods['*']) return false;
    const operation = Object.hasOwn(route.methods, req.method) ? route.methods[req.method] : null;
    // The staff session refuses a caller without the token before it says anything about its methods.
    if (!operation && route.path === '/dataverse/session') return false;
    if (!operation)
      throw refuse(405, `Use ${allowedMethods(route).replaceAll(', ', ' or ')}.`, {
        responseHeaders: { allow: allowedMethods(route) },
      });
    const presented = req.headers['x-sim-csrf'];
    if (needsToken(req.method, operation) && !tokens().some((token) => sameToken(presented, token))) return false;
    if (hasBody(req) && !JSON_CONTENT.test(req.headers['content-type'] ?? ''))
      throw refuse(415, 'Send the request body as application/json.');
    checkQuery(req.method, operation, url.searchParams);
    if (unreadBody(req, operation)) await readAdminBody(req);
    if (document) json(res, 200, openApiDocument(routes, { version, host }));
    return document;
  };
  return { admit, routes };
}
