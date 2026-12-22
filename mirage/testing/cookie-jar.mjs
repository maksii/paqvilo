// The cookies of one HTTP client of a local runtime: a visitor (sessions.mjs) or the administration client (runtime.mjs).
import { AUTH_COOKIE, isCookieChunk } from '../lib/auth-session.mjs';

function cookieOptions(attributes) {
  return new Map(
    attributes.map((attribute) => {
      const index = attribute.indexOf('=');
      return index < 0
        ? [attribute.trim().toLowerCase(), '']
        : [attribute.slice(0, index).trim().toLowerCase(), attribute.slice(index + 1).trim()];
    }),
  );
}

function acceptCookie(entry, target, cookies) {
  const [pair, ...attributes] = entry.split(';'),
    at = pair.indexOf('=');
  if (at < 1 || pair.length > 16384) return;
  const name = pair.slice(0, at).trim(),
    value = pair.slice(at + 1).trim();
  if (!/^[!#$%&'*+.^_`|~\da-z-]+$/i.test(name)) return;
  const options = cookieOptions(attributes);
  if (
    options.has('secure') ||
    (options.has('domain') && options.get('domain').replace(/^\./, '').toLowerCase() !== target.hostname.toLowerCase())
  )
    return;
  const defaultPath = target.pathname.slice(0, target.pathname.lastIndexOf('/')) || '/',
    path = options.get('path')?.startsWith('/') ? options.get('path') : defaultPath,
    key = name + '|' + path;
  const maxAge =
    options.has('max-age') && /^-?\d+$/.test(options.get('max-age')) ? Number(options.get('max-age')) : null;
  let expires;
  if (maxAge !== null) expires = Date.now() + maxAge * 1000;
  else if (options.has('expires')) expires = Date.parse(options.get('expires'));
  else expires = null;
  if (expires !== null && expires <= Date.now()) {
    cookies.delete(key);
    return;
  }
  if (cookies.size >= 64 && !cookies.has(key))
    throw Object.assign(new Error('Portal visitor exceeded its cookie bound.'), { code: 'PortalCookieLimit' });
  cookies.set(key, { name, value, path, expires: Number.isFinite(expires) ? expires : null });
}

const nameOf = (entry) => entry.slice(0, Math.max(0, entry.split(';', 1)[0].indexOf('='))).trim();

/**
 * A cookie jar for one origin. A long session cookie arrives as a base cookie and its chunks (auth-session.mjs); a new
 * session cookie replaces the whole set, so a short session leaves no chunk of a longer one behind.
 */
export function cookieJar() {
  const cookies = new Map();
  return {
    /** Takes the Set-Cookie headers of the answer to a request of `url`. */
    accept(response, url) {
      const returned = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie')].filter(Boolean);
      const sessions = returned.map(nameOf).filter((name) => name.startsWith(AUTH_COOKIE));
      for (const [key, { name }] of cookies)
        if (sessions.some((session) => isCookieChunk(name, session))) cookies.delete(key);
      for (const entry of returned) acceptCookie(entry, new URL(url), cookies);
    },
    /** The Cookie header for a request of `url`, or '' without a cookie for it. */
    header(url) {
      const now = Date.now(),
        pathname = new URL(url).pathname;
      for (const [key, item] of cookies) if (item.expires !== null && item.expires <= now) cookies.delete(key);
      return [...cookies.values()]
        .filter(
          (item) =>
            pathname === item.path || pathname.startsWith(item.path.endsWith('/') ? item.path : item.path + '/'),
        )
        .sort((a, b) => b.path.length - a.path.length)
        .map((item) => `${item.name}=${item.value}`)
        .join('; ');
    },
    clear: () => cookies.clear(),
  };
}
