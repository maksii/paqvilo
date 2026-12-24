// The loopback URL rule. A leaf module: settings contracts check a configured URL with it without loading the outbound
// HTTP runtime, which re-exports it (dataverse-webhooks.mjs).
const LOOPBACK = /^(?:(?:[a-z0-9-]+\.)*localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/** The one loopback guard: http or https to localhost, *.localhost, 127.0.0.0/8 or ::1. TriggerServiceEndpointCheck uses it too. */
export function isLoopbackUrl(text) {
  try {
    const url = new URL(text);
    return ['http:', 'https:'].includes(url.protocol) && LOOPBACK.test(url.hostname);
  } catch {
    return false;
  }
}

/** Marks every request exported content may have caused (loopbackFetch): the administration, the apps and setup refuse it. */
export const CONTENT_REQUEST_HEADER = 'x-mirage-content-request';

/** A Host header, or the host of an address, that names this machine: localhost, 127.0.0.0/8 or ::1, with any port. */
export const loopbackName = (host) => /^(?:localhost|127(?:\.\d+){3}|\[::1\])(?::\d+)?$/i.test(host ?? '');

/**
 * Why a local listener that serves programs must not answer a request: 'host' for a name that is not this machine's, which
 * a web page can point at 127.0.0.1 (DNS rebinding), 'page' for a web page of another site, else null. Programs send neither
 * Origin nor Sec-Fetch-Site. Pages of this machine pass, and those whose origin `allows` accepts.
 */
export function foreignCaller({ headers }, allows = () => false) {
  if (!loopbackName(headers.host)) return 'host';
  const isKnown = (origin) => isLoopbackUrl(origin) || allows(origin);
  if (headers.origin !== undefined) return isKnown(headers.origin) ? null : 'page';
  if (headers['sec-fetch-site'] !== 'cross-site') return null;
  // A link or an image sends no Origin, and localhost and 127.0.0.1 are two sites. A page can hide its Referer, not forge it.
  return isKnown(URL.parse(headers.referer ?? '')?.origin) ? null : 'page';
}
