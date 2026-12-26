// The loopback URL rule. A leaf module: settings contracts check a configured URL with it without loading the outbound
// HTTP runtime, which re-exports it (dataverse-webhooks.mjs).
import { BlockList, isIP } from 'node:net';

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

/**
 * Whether the setting `webhookOrigins` lists the origin (scheme, host and port) of a URL. A URL with a user name or password
 * is never listed, because it can hide the real host from a reader.
 */
export function isListedOrigin(text, origins = []) {
  const url = URL.parse(String(text));
  return Boolean(url && !url.username && !url.password && origins.includes(url.origin));
}

// Never called, whatever a setting lists: link-local addresses, where a cloud machine finds its metadata and credentials, the
// metadata addresses outside that range, and addresses that name no single host. BlockList also finds an IPv4 address that
// is written as IPv6 (::ffff:169.254.169.254).
const FORBIDDEN = new BlockList();
for (const [network, prefix, family] of [
  ['0.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'], // NOSONAR: refused address, link-local, cloud metadata
  ['224.0.0.0', 3, 'ipv4'], // NOSONAR: refused address, multicast, reserved and broadcast
  ['100.100.100.200', 32, 'ipv4'], // NOSONAR: refused address, Alibaba Cloud metadata
  ['168.63.129.16', 32, 'ipv4'], // NOSONAR: refused address, Azure platform address
  ['192.0.0.192', 32, 'ipv4'], // NOSONAR: refused address, Oracle Cloud metadata
  ['::', 128, 'ipv6'],
  ['::a9fe:0', 112, 'ipv6'], // NOSONAR: refused address, 169.254.0.0/16 as an IPv4-compatible address
  ['64:ff9b::a9fe:0', 112, 'ipv6'], // NOSONAR: refused address, 169.254.0.0/16 through NAT64
  ['2002:a9fe::', 32, 'ipv6'], // NOSONAR: refused address, 169.254.0.0/16 through 6to4
  ['fd00:ec2::', 32, 'ipv6'], // NOSONAR: refused address, Amazon EC2 services, metadata at ::254
  ['fd20:ce::254', 128, 'ipv6'], // NOSONAR: refused address, Google Cloud metadata
  ['fe80::', 10, 'ipv6'], // NOSONAR: refused address, link-local
  ['ff00::', 8, 'ipv6'], // NOSONAR: refused address, multicast
])
  FORBIDDEN.addSubnet(network, prefix, family);

/** Whether an address (an IP literal, also with brackets or a zone) is one that no outgoing request may reach. */
export function isForbiddenAddress(text) {
  const [address] = String(text)
    .replace(/^\[|\]$/g, '')
    .split('%');
  const family = isIP(address);
  return family !== 0 && FORBIDDEN.check(address, family === 6 ? 'ipv6' : 'ipv4');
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
