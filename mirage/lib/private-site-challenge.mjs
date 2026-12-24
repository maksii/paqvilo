// How a private site answers a visitor that it has not admitted. Recorded live 2026-12-24 without any cookie, two runs that
// agree, for GET and POST of a page, a web file and /_api/<set>:
//   without X-Requested-With: 302 to the sign-in, whatever Accept says, without a content type or a body
//   with X-Requested-With: XMLHttpRequest: /_api answers 401, a page or web file 200 with the refusal in X-Responded-JSON
//     (its value was read on a page only); both without a content type or a body, and not to be cached
// HEAD, other methods, /_services/ and other values of X-Requested-With were not recorded.
import { documentNavigation } from './admin-origin.mjs';

const RECORDED_METHODS = new Set(['GET', 'POST']);
// The other addresses that start like this are the platform's and Mirage's own.
const OWN_ADDRESS = /^\/(?:_|resource\/)/i;

const recorded = (req, pathname) => {
  const path = pathname.replace(/\/{2,}/g, '/');
  return RECORDED_METHODS.has(req.method) && (path.startsWith('/_api/') || !OWN_ADDRESS.test(path));
};
const wantsDocument = (req) =>
  documentNavigation(req) || (['GET', 'HEAD'].includes(req.method) && /\btext\/html\b/i.test(req.headers.accept ?? ''));

/** 'redirect' to the sign-in, 'script' for the answer to a script, or null for the local refusal. */
export function privateSiteChallenge(req, pathname) {
  const requestedWith = req.headers['x-requested-with'];
  if (recorded(req, pathname)) {
    if (requestedWith === undefined) return 'redirect';
    if (requestedWith === 'XMLHttpRequest') return 'script';
  }
  // Not recorded: only a request for a document is sent to the sign-in.
  return wantsDocument(req) ? 'redirect' : null;
}

/**
 * The value of X-Responded-JSON: the status that a script would have got, and the sign-in address. The site writes each
 * slash of the JSON escaped.
 */
export const respondedJson = (status, location) =>
  JSON.stringify({ status, headers: { location } }).replaceAll('/', String.raw`\/`);

/** The answer to a script; `signIn` is the site's sign-in address with its return URL. */
export function answerPrivateSiteScript(res, pathname, signIn) {
  const api = pathname.replace(/\/{2,}/g, '/').startsWith('/_api/');
  res.writeHead(api ? 401 : 200, {
    'cache-control': 'no-cache, no-store, must-revalidate',
    pragma: 'no-cache',
    expires: '-1',
    ...(api ? {} : { 'x-responded-json': respondedJson(401, signIn) }),
    'content-length': '0',
  });
  res.end();
}
