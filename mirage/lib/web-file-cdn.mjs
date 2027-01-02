// Local model of the static file policy at https://learn.microsoft.com/power-pages/configure/configure-cdn.
// Only the file bytes and the date of these bytes live here. The router still checks publication and access on every request and
// builds the headers, provenance and debugging variant anew. Never store a rendered page or a response.
import { createHash } from 'node:crypto';
import { siteSetting } from './redirects.mjs';

const DEFAULT_EXTENSIONS = new Set('css js png svg jpg ico woff2 gif ttf woff eot otf tts jpeg 7z mp3 mp4'.split(' '));
const HOUR = 3600000;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 256;
// The explicit rule set from https://learn.microsoft.com/power-pages/configure/azure-front-door.
const FRONT_DOOR_EXTENSIONS = new Set('css png jpg js svg woff ico'.split(' '));
const WEEK = 7 * 24 * HOUR;

function extensions(portal) {
  const setting = siteSetting(portal, 'ContentDeliveryNetwork/FileExtensions');
  if (setting == null) return DEFAULT_EXTENSIONS;
  const names = String(setting)
    .toLowerCase()
    .split(/[\s,;]+/);
  return new Set(names.map((name) => name.replace(/^\./, '')).filter((name) => /^[a-z0-9]+$/.test(name)));
}

function privateRequest({ req, identity, preview, local }) {
  return !local || preview || identity.id || identity.contactId || identity.authenticated || req.headers.authorization;
}

function bypass({ req, search, revalidate }, frontDoor) {
  if (revalidate || (search && !frontDoor)) return true;
  if (req.method !== 'GET' && (frontDoor || req.method !== 'HEAD')) return true;
  const headers = req.headers;
  if (headers.range) return true;
  return (
    /\b(?:no-cache|no-store|max-age\s*=\s*0)\b/i.test(headers['cache-control']) || /\bno-cache\b/i.test(headers.pragma)
  );
}

// Use Query String is order-independent. Keep the original encoding and duplicate parameters.
// Do not retain query values in the cache or emit them with the response.
function frontDoorKey({ pathname, search }) {
  const parts = search
    ? search
        .slice(1)
        .split('&')
        .sort((a, b) => Number(a > b) - Number(a < b))
    : [];
  return createHash('sha256')
    .update(JSON.stringify([pathname, parts]))
    .digest('hex');
}

function response({ body, modified }, frontDoor, now, age) {
  if (!frontDoor && age == null) return { body, modified };
  const headers = { 'x-cache': age == null ? 'TCP_MISS' : 'TCP_HIT' };
  if (age != null) headers.age = String(Math.floor(age / 1000));
  if (frontDoor) {
    headers['cache-control'] = 'public, max-age=604800';
    headers.expires = new Date(now + WEEK - (age ?? 0)).toUTCString();
  }
  return { body, modified, headers };
}

function cacheFor(portal, frontDoor) {
  const eligible = frontDoor ? FRONT_DOOR_EXTENSIONS : extensions(portal);
  const lifetime = frontDoor ? WEEK : HOUR;
  const files = new Map();
  let bytes = 0;
  function remove(key) {
    bytes -= files.get(key).body.byteLength;
    files.delete(key);
  }
  return async (asset, name, request, read, modified) => {
    const ext = /\.([a-z0-9]+)$/.exec(frontDoor ? request.pathname : name.toLowerCase())?.[1];
    if (!eligible.has(ext)) return origin(read, modified);
    const { now } = request;
    const key = frontDoor ? frontDoorKey(request) : asset;
    const entry = files.get(key);
    if (entry) {
      const age = now - entry.created;
      if (entry.asset === asset && age >= 0 && age < lifetime) return response(entry, frontDoor, now, age);
      remove(key);
    }
    const body = await read();
    // Another miss may already have filled this entry while the provider read was pending.
    if (body.byteLength <= MAX_BYTES && !files.has(key)) {
      while (files.size >= MAX_FILES || bytes + body.byteLength > MAX_BYTES) remove(files.keys().next().value);
      files.set(key, { asset, body, modified, created: now });
      bytes += body.byteLength;
    }
    return response({ body, modified }, frontDoor, now);
  };
}

const origin = async (read, modified) => ({ body: await read(), modified });

/** The network the site was observed with: 'enabled' or 'azure-front-door-static', else null. */
export const observedCdn = (portal) => {
  const network = portal.observed?.contentDeliveryNetwork;
  return ['enabled', 'azure-front-door-static'].includes(network) ? network : null;
};

// A source reload or setting override replaces the portal object. An in-flight read can populate
// only its own generation. A separate simulator never shares these bytes.
export function createWebFileCdn() {
  const sites = new WeakMap();
  return (portal, asset, name, request) => {
    const network = observedCdn(portal);
    if (!network) return { read: origin };
    const frontDoor = network === 'azure-front-door-static';
    if (portal.observed.siteVisibility !== 'public' || privateRequest(request))
      return { read: origin, private: true, headers: frontDoor ? { 'x-cache': 'PRIVATE_NOSTORE' } : undefined };
    if (bypass(request, frontDoor)) return { read: origin };
    if (!sites.has(portal)) sites.set(portal, cacheFor(portal, frontDoor));
    const lookup = sites.get(portal);
    // modified: the date of the file that load reads. A hit answers the one of the bytes it holds.
    return { read: (load, modified) => lookup(asset, name, request, load, modified) };
  };
}
