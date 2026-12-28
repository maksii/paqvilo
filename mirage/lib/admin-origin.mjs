import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';
import { CONTENT_REQUEST_HEADER } from './loopback-url.mjs';

// Admin family: /_sim (before the rewrite to /__sim), /__sim and /_setup, with any subpath.
const ADMIN_FAMILY = /^\/(?:_sim|__sim|_setup)(?:\/|$)/;

const SIM_PREFIX = /^\/_sim(?=\/|$)/;
const PORTAL_DOCUMENTS = /^\/_apps\/portal-documents(?:\/|$)/;
const EVENTS = /^\/__sim\/events$/;
const SIGN_IN = /^\/__sim\/sign-in$/;
const FORM_SUBMIT = /^\/__sim\/forms\/(?:entityform|webform)\/[^/]+\/submit$/;
const FRAME_READY = /^\/__sim\/frame-ready\/[^/]+$/;
const FOOTER_OVERLAP = /^\/__sim\/footer-overlap$/;
const PERSONA_STATIC =
  /^\/__sim\/(?:persona-picker\.css|persona-picker\.mjs|persona-search\.mjs|persona-picker-view\.mjs)$/;
const PERSONAS = /^\/__sim\/api\/personas$/;
const FLOW_INVOKE = /^\/__sim\/api\/flow-triggers\/[^/]+\/triggers\/[^/]+\/paths\/invoke$/;
const SESSION_TICKET = /^\/__sim\/session-token\/[^/]+$/;
// The rich text editor's inserted image reads its full-size image through the Dataverse path on the portal host
// (Learn, Power Pages rich text editor tutorial: src /api/data/v9.0/msdyn_richtextfiles(<id>)/msdyn_imageblob/$value
// ?size=full); Mirage answers it as the /_api read of the same image. Only this read; every other /api/data path stays
// the apps'.
const RICH_TEXT_IMAGE =
  /^\/api\/data\/v9\.\d\/(msdyn_richtextfiles\([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\)\/msdyn_imageblob\/\$value)$/i;
// The editor's link to an attached text or PDF file, recorded 2026-12-24 in two runs with GET and v9.1 only.
const RICH_TEXT_FILE =
  /^\/api\/data\/v9\.1\/(msdyn_richtextfiles\([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\)\/msdyn_fileblob\/\$value)$/i;
const PORTAL_PAGE_PATHS = [SIGN_IN, /^\/__sim\/forms\//, FRAME_READY, FOOTER_OVERLAP, /^\/__sim\/session-token\//];
const LOG_CHANNELS = new Set(['logs', 'trace']);
const GET_OR_HEAD = new Set(['GET', 'HEAD']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SAME_SITE = new Set(['same-origin', 'none']);
const TOKEN_HEADERS = ['x-sim-csrf', '__requestverificationtoken'];
const NO_PACK_ENDPOINTS = () => false;

const MESSAGES = {
  PublicNameRefused: 'This address answers only on the loopback address of the runtime.',
  AdminOriginRequired: 'Open the administration on its own address.',
  AppsOriginRequired: 'Open the apps on their own address.',
  PortalOriginRequired: 'Use the portal address for this request.',
  CrossOriginAdminRequest: 'The administration accepts requests only from its own origin.',
  CrossSiteAdminRequest: 'The administration accepts requests only from its own site.',
  CrossOriginAppsRequest: 'The apps accept requests only from their own origin.',
  CrossSiteAppsRequest: 'The apps accept requests only from their own site.',
  ContentRequestRefused: 'Flows, web hooks and connectors cannot call the administration, the apps or setup.',
};

// Route entries are { methods: Set | null (any), test(pathname, url) }.
function pathRoute(methods, pattern) {
  return { methods, test: (pathname) => pattern.test(pathname) };
}

function eventChannelsAllowed(url) {
  const channels = url.searchParams.get('channels');
  if (channels === null) return true;
  return !channels.split(',').some((channel) => LOG_CHANNELS.has(channel.trim()));
}

export const STAFF_SESSION_ROUTE = Object.assign(/^\/__sim\/api\/dataverse\/session\/?$/, {
  methods: new Set(['GET', 'POST', 'DELETE']),
});

const FLOW_INVOKE_ROUTE = pathRoute(null, FLOW_INVOKE);

export const PORTAL_ROUTES = [
  { methods: GET_OR_HEAD, test: (pathname, url) => EVENTS.test(pathname) && eventChannelsAllowed(url) },
  pathRoute(new Set(['POST']), FORM_SUBMIT),
  pathRoute(new Set(['GET', 'HEAD', 'POST']), SIGN_IN),
  pathRoute(new Set(['GET', 'HEAD', 'POST']), FRAME_READY),
  pathRoute(new Set(['POST']), FOOTER_OVERLAP),
  pathRoute(GET_OR_HEAD, PERSONA_STATIC),
  pathRoute(GET_OR_HEAD, PERSONAS),
  FLOW_INVOKE_ROUTE,
  pathRoute(GET_OR_HEAD, SESSION_TICKET),
  pathRoute(GET_OR_HEAD, RICH_TEXT_IMAGE),
  pathRoute(new Set(['GET']), RICH_TEXT_FILE),
];

/** The portal Web API path of a rich text image or attached file read on the Dataverse path, or null. */
export function portalRichTextImagePath(pathname) {
  const target = (RICH_TEXT_IMAGE.exec(pathname) ?? RICH_TEXT_FILE.exec(pathname))?.[1];
  return target ? '/_api/' + target : null;
}

export const STANDALONE_ROUTES = [STAFF_SESSION_ROUTE, FLOW_INVOKE_ROUTE];

function canonicalPath(pathname) {
  return pathname.replace(SIM_PREFIX, '/__sim');
}

export function appsPath(pathname) {
  const path = canonicalPath(pathname);
  if (path === '/main.aspx' || path.startsWith('/api/data/v9.')) return true;
  if (path === '/_apps' || path.startsWith('/_apps/')) return !PORTAL_DOCUMENTS.test(path);
  return STAFF_SESSION_ROUTE.test(path);
}

// What a page of the site needs from the simulator, also under a public name: its forms and frames. The persona sign-in is
// not among them: it lists test persons and can start a runtime.
const PUBLIC_ROUTES = [
  pathRoute(new Set(['POST']), FORM_SUBMIT),
  pathRoute(new Set(['GET', 'HEAD', 'POST']), FRAME_READY),
  pathRoute(new Set(['POST']), FOOTER_OVERLAP),
  pathRoute(GET_OR_HEAD, RICH_TEXT_IMAGE),
  pathRoute(new Set(['GET']), RICH_TEXT_FILE),
];
const RUNTIME_FAMILY = /^\/(?:_sim|__sim|_setup|_apps|main\.aspx|api\/data|\.well-known\/paqvilo)(?:\/|$)/i;

// Every spelling that some layer could read as the path: decoded until it stops changing, with single slashes.
function* spellings(pathname) {
  let path = pathname;
  for (let round = 0; round < 4; round++) {
    path = path.replaceAll('\\', '/').replace(/\/{2,}/g, '/');
    yield new URL(path, 'http://local.invalid').pathname; // NOSONAR: reserved placeholder host, not a real transport
    let decoded;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return;
    }
    if (decoded === path) return;
    path = decoded;
  }
}

/**
 * The verdict of a request to the portal listener under one of its public names (publicOrigins); null when it is served.
 * The name opens the pages of the site: never the administration, the setup, the apps or the runtime's identity, whatever the
 * method or the headers are. `isLive` says that the runtime reads a connected real site, which no other machine may use.
 */
export function publicNameVerdict(req, url, { isLive = false, isPackEndpoint = NO_PACK_ENDPOINTS } = {}) {
  if (isLive || req.headers[CONTENT_REQUEST_HEADER] !== undefined) return refuse(403, 'PublicNameRefused');
  if (![...spellings(url.pathname)].some((path) => RUNTIME_FAMILY.test(path))) return null;
  if (PORTAL_DOCUMENTS.test(url.pathname) || PUBLIC_ROUTES.some((route) => routeAllows(req, url, route))) return null;
  // The server answers a path of a pack before any route of the administration; only the apps have a route ahead of it.
  const path = canonicalPath(url.pathname);
  if (isPackEndpoint(path, req.method) && !appsPath(path)) return null;
  return refuse(403, 'PublicNameRefused');
}

export function browserRequest(req) {
  return req.headers['sec-fetch-site'] !== undefined || req.headers.origin !== undefined;
}

export function documentNavigation(req) {
  return GET_OR_HEAD.has(req.method) && req.headers['sec-fetch-mode'] === 'navigate';
}

// isPackEndpoint(pathname, method) answers true for a pack endpoint path; a missing callback means no pack endpoints.
// adminServes passes an undefined method, so the callback must answer for every method of that path.
export function adminServes(pathname, isPackEndpoint = NO_PACK_ENDPOINTS) {
  const path = canonicalPath(pathname);
  if (!ADMIN_FAMILY.test(path)) return false;
  if (PORTAL_PAGE_PATHS.some((pattern) => pattern.test(path))) return false;
  return !isPackEndpoint(path, undefined);
}

function refuse(status, code) {
  return { status, code, message: MESSAGES[code] };
}

// A Host header that is not the listener's own address: refused before any path or Origin is judged.
export function hostRefusal() {
  return { status: 403, code: 'INVALID_REQUEST', message: 'Invalid Host header.' };
}

// Location is built by concatenation so that a path such as //host/x stays a path on the listener's own host.
function redirect(origin, url, code) {
  return { ...refuse(302, code), location: `${origin}${url.pathname}${url.search}` };
}

function familyOf(pathname) {
  if (appsPath(pathname)) return 'apps';
  return ADMIN_FAMILY.test(pathname) ? 'admin' : null;
}

function routeAllows(req, url, route) {
  if (route.methods !== null && !route.methods.has(req.method)) return false;
  return route.test(canonicalPath(url.pathname), url);
}

function portalRefusal(req, url, family, { adminOrigin, appsOrigin }) {
  const code = family === 'apps' ? 'AppsOriginRequired' : 'AdminOriginRequired';
  if (!documentNavigation(req)) return refuse(403, code);
  return redirect(family === 'apps' ? appsOrigin : adminOrigin, url, code);
}

// A request exported content may have caused (loopbackFetch) reaches a flow's signed callback URL only, on every listener.
function contentRefusal(req, url) {
  if (req.headers[CONTENT_REQUEST_HEADER] === undefined || FLOW_INVOKE.test(canonicalPath(url.pathname))) return null;
  return refuse(403, 'ContentRequestRefused');
}

// isPackEndpoint(pathname, method) answers true for a pack endpoint path; a missing callback means no pack endpoints.
// The Host header is checked by the server, not here.
export function portalVerdict(
  req,
  url,
  { adminOrigin, appsOrigin = null, routes, isPackEndpoint = NO_PACK_ENDPOINTS },
) {
  const family = familyOf(url.pathname);
  if (family === null) return null;
  const path = canonicalPath(url.pathname);
  const content = contentRefusal(req, url);
  if (content !== null) return isPackEndpoint(path, req.method) ? null : content;
  if (!browserRequest(req)) return null;
  if (family === 'apps' && appsOrigin === null) return null;
  if (routes.some((route) => routeAllows(req, url, route)) || isPackEndpoint(path, req.method)) return null;
  return portalRefusal(req, url, family, { adminOrigin, appsOrigin });
}

function listenerRefusal(req, origin, kind) {
  const requestOrigin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if (requestOrigin !== undefined && requestOrigin !== origin) return refuse(403, `CrossOrigin${kind}Request`);
  if (site === undefined) return null;
  if (!SAME_SITE.has(site) && !documentNavigation(req)) return refuse(403, `CrossSite${kind}Request`);
  if (!SAFE_METHODS.has(req.method) && requestOrigin === undefined) return refuse(403, `CrossOrigin${kind}Request`);
  return null;
}

// serves is a boolean, or a function of the canonical pathname.
function servesPath(serves, pathname) {
  return typeof serves === 'function' ? serves(pathname) : Boolean(serves);
}

export function listenerVerdict(req, url, { origin, fallbackOrigin, serves, kind }) {
  const refused = contentRefusal(req, url) ?? listenerRefusal(req, origin, kind);
  if (refused !== null) return refused;
  if (servesPath(serves, canonicalPath(url.pathname))) return null;
  if (GET_OR_HEAD.has(req.method)) return redirect(fallbackOrigin, url, 'PortalOriginRequired');
  return refuse(404, 'PortalOriginRequired');
}

// Constant-time comparison; a value that is not a string, or an expected token that is empty or not a string, never matches.
export function sameToken(value, expected) {
  if (typeof value !== 'string' || typeof expected !== 'string' || expected === '') return false;
  const actual = Buffer.from(value);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

// Mutates req.headers. The admin token becomes the page token or the apps token, never reaching a page.
export function normalizeTokenHeaders(req, pathname, { adminToken, pageToken, appsToken }) {
  const path = canonicalPath(pathname);
  if (path.startsWith('/__sim/api/') && !STAFF_SESSION_ROUTE.test(path)) return;
  const replacement = appsPath(path) ? appsToken : pageToken;
  for (const name of TOKEN_HEADERS) {
    if (sameToken(req.headers[name], adminToken)) req.headers[name] = replacement;
  }
}

export function answerVerdict(res, verdict) {
  if (verdict.location !== undefined) {
    res.writeHead(verdict.status, { location: verdict.location, 'cache-control': 'no-store' });
    res.end();
    return;
  }
  res.writeHead(verdict.status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify({ error: { code: verdict.code, message: verdict.message } }));
}
