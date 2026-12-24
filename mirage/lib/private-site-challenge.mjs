// How a private site answers a visitor that it has not admitted. Recorded live 2026-12-24 without any cookie, three runs on
// two sites that agree, for GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS and TRACE:
//   X-Requested-With exactly XMLHttpRequest: 401 for a path that starts with /_api/ (lower case, after percent-decoding),
//     200 with the refusal in X-Responded-JSON for any other path
//   any other value, or none: 302 to the sign-in, whatever Accept says
// All without a body or a content type, and not to be cached. The platform's own addresses (/_services/, /_portal/,
// /resource/, ...) are refused like a page, except the three of answeredWithoutAdmission for the recorded visitors.
import { documentNavigation } from './admin-origin.mjs';
import { isCookieChunk } from './auth-session.mjs';
import { isPortalBindingCookie } from './portal-request-tokens.mjs';

// Mirage's own addresses on the portal listener; a hosted site has none of them.
const OWN_ADDRESS = /^\/__sim(?:[/-]|$)/;
const ANSWERED = new Map([
  ['/_services/about', 'about'],
  ['/_layout/tokenhtml', 'token'],
  ['/favicon.ico', 'favicon'],
]);

const NOT_CACHED = Object.freeze({
  'cache-control': 'no-cache, no-store, must-revalidate',
  pragma: 'no-cache',
  expires: '-1',
});
/** The headers that every refusal has in common. */
export const REFUSAL_HEADERS = Object.freeze({ ...NOT_CACHED, 'content-length': '0' });

const fromScript = (req) => req.headers['x-requested-with'] === 'XMLHttpRequest';
const wantsDocument = (req) =>
  documentNavigation(req) || (['GET', 'HEAD'].includes(req.method) && /\btext\/html\b/i.test(req.headers.accept ?? ''));

function webApiPath(pathname) {
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // A path that cannot be decoded is read as it was sent.
  }
  return path.replace(/\/{2,}/g, '/').startsWith('/_api/');
}

/** 'redirect' to the sign-in, 'script' for the answer to a script, or null for the local refusal of an own address. */
export function privateSiteChallenge(req, pathname) {
  if (OWN_ADDRESS.test(pathname)) return wantsDocument(req) ? 'redirect' : null;
  return fromScript(req) ? 'script' : 'redirect';
}

// The cookies that a site itself gives a visitor who is not admitted.
const SITE_COOKIE =
  /^(?:Dynamics365PortalAnalytics|ARRAffinity|ARRAffinitySameSite|__RequestVerificationToken|OpenIdConnect\.nonce\..+|timeZoneCode)$/;
const siteCookie = (name) => SITE_COOKIE.test(name) || isPortalBindingCookie(name);

/**
 * Whether a visitor with these cookies and without admission is one of the recorded (2026-12-24, two or three runs on two
 * sites): never admitted, with the site's own cookies only; an admission whose cookie is cut short; or a contact with the
 * web role Administrators who is signed in to the portal. Every other one is not recorded: an expired or changed
 * admission, another contact, an admission cookie beside a portal session, a cookie that the site does not set.
 * @param {string[]} names the names of the request's cookies
 * @param {{admission: string, session: string, cutShort: () => boolean, administrator: () => boolean}} visitor the names
 *   of the admission's and the portal session's cookie, and what they hold
 */
export function recordedWithoutAdmission(names, { admission, session, cutShort, administrator }) {
  const others = names.filter((name) => !siteCookie(name));
  if (!others.length) return names.length > 0;
  if (others.includes(admission)) return others.length === 1 && cutShort();
  const own = (name) => name === session || isCookieChunk(name, session) || name === 'adxPreviewUnpublishedEntities';
  return others.includes(session) && others.every(own) && administrator();
}

/**
 * The address that a private site answers without admission: 'about', 'token', 'favicon' (only where the site has no such
 * file), or null. Exactly the recorded requests: GET, and HEAD of the status page without X-Requested-With and without
 * any cookie. `recorded` tells whether a visitor with cookies is a recorded one.
 */
export function answeredWithoutAdmission(req, pathname, recorded) {
  const address = ANSWERED.get(pathname) ?? null;
  if (!address) return null;
  if (req.method === 'GET') return !req.headers.cookie || recorded() ? address : null;
  return req.method === 'HEAD' && address === 'about' && !fromScript(req) && !req.headers.cookie ? address : null;
}

/**
 * The value of X-Responded-JSON: the status that a script would have got, and the sign-in address. The site writes each
 * slash of the JSON escaped.
 */
export const respondedJson = (status, location) =>
  JSON.stringify({ status, headers: { location } }).replaceAll('/', String.raw`\/`);

/** The answer to a script; `signIn` is the site's sign-in address with its return URL, `headers(status)` the site's own. */
export function answerPrivateSiteScript(res, pathname, signIn, headers) {
  const status = webApiPath(pathname) ? 401 : 200;
  res.writeHead(status, {
    ...headers(status),
    ...REFUSAL_HEADERS,
    ...(status === 401 ? {} : { 'x-responded-json': respondedJson(401, signIn) }),
  });
  res.end();
}

// The recorded 404 of a missing /favicon.ico has two bodies: the first answer of a run a longer HTML page, each later one
// this text without a content type or a site header. Mirage always sends the text.
const FAVICON_BODY = 'This is a marker file generated by the precompilation tool, and should not be deleted!';

export function answerMissingFavicon(res) {
  res.writeHead(404, { 'content-length': Buffer.byteLength(FAVICON_BODY) });
  res.end(FAVICON_BODY);
}

/** The status page as a private site sends it: with the headers of its refusals. */
export function answerStatusPage(req, res, document, headers) {
  const body = Buffer.from(document, 'utf8');
  res.writeHead(200, {
    ...headers,
    ...NOT_CACHED,
    'content-type': 'text/html; charset=utf-8',
    'content-length': body.byteLength,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}
