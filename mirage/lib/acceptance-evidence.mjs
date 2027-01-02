// The text and URLs acceptance evidence may hold: no credentials, and no query values of a live portal.
import { stripAnsi } from './text-scanning.mjs';
import { auditPairs } from './audit-log.mjs';
import { redactUrl } from './parity-evidence.mjs';

export const safeUrl = (value) => {
  try {
    const url = new URL(value);
    return url.origin + url.pathname;
  } catch {
    return '<invalid URL>';
  }
};
export const failureUrl = (value, { isLive = false } = {}) => {
  try {
    const url = new URL(value);
    // Live portal URLs keep the path and parameter names only; the fragment never reaches evidence.
    if (isLive) return redactUrl(url.origin + url.pathname + url.search);
    const query = new URLSearchParams(auditPairs(url.searchParams));
    return url.origin + url.pathname + (url.search ? '?' + query.toString() : '');
  } catch {
    return '<invalid URL>';
  }
};
export const safeMessage = (value) =>
  stripAnsi(value)
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/((?:access_token|id_token|password|secret|authorization|cookie)\s*[=:]\s*)[^\s&]+/gi, '$1[redacted]')
    // Sentence punctuation after a URL (`origin http://127.0.0.1:1; start ...`) is not part of it.
    .replace(/https?:\/\/[^\s)]+/g, (url) => {
      let end = url.length;
      while (end > 0 && ';,.:'.includes(url[end - 1])) end--;
      return safeUrl(url.slice(0, end)) + url.slice(end);
    });
export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '[::1]']);
export const loopback = (value) => {
  const url = new URL(value);
  if (!LOOPBACK_HOSTS.includes(url.hostname) || url.username || url.password)
    throw new Error('Local simulator and browser debugging addresses must use loopback without credentials.');
  return url;
};
const decodedPath = (path) => {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
};
/**
 * Whether two paths are the same address, however each is spelled: a browser reports a space or a letter outside ASCII in
 * its percent-encoded form, and a project writes it as it reads.
 */
export const samePath = (a, b) => a === b || (Boolean(a && b) && decodedPath(a) === decodedPath(b));
/** The path of an absolute URL, or null. */
export const urlPath = (value) => {
  try {
    return new URL(value).pathname;
  } catch {
    return null;
  }
};
