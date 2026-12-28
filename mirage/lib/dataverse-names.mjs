// The names of the Dataverse listener: loopback, and the public origins that the user listed for a gateway of their own
// (dataverse.publicOrigins, dataverse.publicAuthority). It decides which Host is served, which origin the answers name,
// which issuer and audience a token needs, and where users sign in, also when the authority is another runtime
// (dataverse.trustedAuthority). The listener itself stays on loopback.
import { organizationServiceOrigin } from './dataverse-organization.mjs';
import { GRAPH_ORIGIN, isLoopbackOrigin } from './dataverse-settings.mjs';
import { createTrustedKeys, readBearer } from './dataverse-trusted-keys.mjs';

const HOST = /^[a-z0-9.:[\]-]+$/i;
const LOOPBACK_NAMES = ['127.0.0.1', 'localhost', '[::1]'];

/**
 * The listed origin that a Host header names, or null: the whole host and port, never a part of them. The scheme is the
 * configured one, because no header can choose it.
 */
export function listedOriginFinder(origins) {
  const served = origins.map((origin) => new URL(origin));
  return (host) => {
    if (!served.length || !HOST.test(host ?? '')) return null;
    return served.find((url) => URL.parse(`${url.protocol}//${host}`)?.host === url.host)?.origin ?? null;
  };
}

const audiencesOf = (origin) => [origin, `${origin}/`];

export function createDataverseNames({ settings = {}, authority, tenantId, log, clock, report }) {
  const { publicAuthority = null, authorityFor = null, trustedAuthority = null } = settings;
  const isGraph = (origin) => origin === GRAPH_ORIGIN;
  const publicOrigins = (settings.publicOrigins ?? []).filter((origin) => !isGraph(origin));
  const listed = new Set(publicOrigins);
  const publicOriginOf = listedOriginFinder([
    ...(settings.publicOrigins ?? []),
    ...(publicAuthority ? [publicAuthority] : []),
  ]);
  const trusted = trustedAuthority && createTrustedKeys(trustedAuthority, { tenantId, log, clock, report });
  let loopback = [];

  // <org>.crmN.dynamics.com and <org>.api.crmN.dynamics.com are two addresses of one environment.
  const sameOrganization = (origin) =>
    publicOrigins.filter((item) => organizationServiceOrigin(item) === organizationServiceOrigin(origin));
  /** The address of the organization's SOAP and Web API endpoints; the .api host only when it is listed as well. */
  const serviceOrigin = (origin) => {
    if (!listed.has(origin)) return organizationServiceOrigin(origin);
    const service = organizationServiceOrigin(origin);
    return listed.has(service) ? service : origin;
  };
  /** The address of the organization's pages, for a request that used its .api host. */
  const webOrigin = (origin) =>
    sameOrganization(origin).find((item) => organizationServiceOrigin(item) !== item) ?? origin;

  const isAuthority = (origin) => origin === publicAuthority;
  /** Where the users of a request at `origin` sign in: a name of the same kind (public or loopback) when there is one. */
  const authorityOf = (origin) => {
    if (trustedAuthority) {
      const { issuers } = trustedAuthority;
      return issuers.find((issuer) => isLoopbackOrigin(issuer) === !listed.has(origin)) ?? issuers[0];
    }
    return listed.has(origin) && publicAuthority ? publicAuthority : origin;
  };
  // The issuers of this runtime's own key for a request at `origin`. The public authority also signs in for loopback
  // addresses: a client library may need its name while the application keeps the local address.
  const ownIssuers = (origin) => {
    if (trustedAuthority || !publicAuthority) return [origin];
    return listed.has(origin) ? [publicAuthority] : [origin, publicAuthority];
  };

  /** Checks a bearer sent to `origin`; `audiences` replaces the organization's own addresses there. */
  const verify = (
    header,
    origin,
    audiences = [origin, ...sameOrganization(origin)].flatMap(audiencesOf),
    issuers = ownIssuers(origin),
  ) => {
    const issuer = trusted?.issuerIn(header);
    if (issuer) {
      const answer = authority.verifyBearer(header, { origin: issuer, tenantId, audiences, keyOf: trusted.keyOf });
      if (['expired', 'not-yet-valid'].includes(answer.reason)) trusted.watch?.later();
      return answer;
    }
    let verdict;
    for (const own of issuers) {
      verdict = authority.verifyBearer(header, { origin: own, tenantId, audiences });
      if (verdict.reason !== 'issuer') return verdict;
    }
    return verdict;
  };

  return {
    /** The public origin that a Host header names, or null. */
    publicOriginOf,
    /** The organization's own public addresses: Microsoft Graph's name is another service. */
    publicOrigins,
    isPublic: (origin) => listed.has(origin) || isAuthority(origin) || isGraph(origin),
    isAuthority,
    isGraph,
    /** Whether requests under this origin reach the organization's data. */
    servesData: (origin) => !isAuthority(origin) && !isGraph(origin),
    /** Whether the sign-in and token endpoints answer under this origin. */
    signsIn: (origin) => authorityOf(origin) === origin || isAuthority(origin),
    authorityOf,
    serviceOrigin,
    webOrigin,
    /** The organizations that the authority issues tokens for when it is asked under `origin`. */
    resourcesAt(origin) {
      const others = authorityFor?.organizations ?? [];
      return isAuthority(origin) ? [...publicOrigins, ...loopback, ...others] : [origin, ...others];
    },
    /** The issuer of a token that this runtime makes for one of its own public names; null for any other resource. */
    issuerFor(resource) {
      const origin = String(resource).replace(/\/$/, '');
      return listed.has(origin) ? ownIssuers(origin)[0] : null;
    },
    verify,
    /** Checks a bearer for Microsoft Graph. Graph is one service for every name here, so each issuer of this runtime counts. */
    verifyGraph: (header, origin, audiences) =>
      verify(header, origin, audiences, [
        ...new Set([origin, ...loopback, ...publicOrigins, ...(publicAuthority ? [publicAuthority] : [])]),
      ]),
    /** Reads the keys of a trusted authority that `header` needs; call it before verify. */
    prepare: async (header) => trusted?.prepare(header),
    /** The key id and the signature check that name a refusal's reason (bearerRefusalReason). */
    signedBy: (header) => {
      if (!trusted?.issuerIn(header)) return { kid: () => authority.kid, signed: (token) => authority.signs?.(token) };
      const { kid } = readBearer(header).head ?? {};
      return {
        kid: () => (trusted.keyOf(kid) ? kid : ''),
        signed: (token) => authority.signs(token, trusted.keyOf(kid)),
      };
    },
    /** Compares the time of a trusted authority with the clock; `close` ends the watch (authority-time.mjs). */
    checkTime: () => trusted?.watch?.check(),
    close: () => trusted?.watch?.close(),
    /** The listeners' addresses, once they are known. */
    listening(origins, hosts = []) {
      const names = [...new Set([...LOOPBACK_NAMES, ...hosts])];
      loopback = origins.flatMap((origin) =>
        names.map((name) => {
          const url = new URL(origin);
          url.hostname = name;
          return url.origin;
        }),
      );
    },
  };
}
