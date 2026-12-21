// Local model of the static file policy at https://learn.microsoft.com/power-pages/configure/configure-cdn.
// Only the file bytes live here. The router still checks publication and access on every request and
// builds the headers, provenance and debugging variant anew. Never store a rendered page or a response.
import { siteSetting } from './redirects.mjs';

const DEFAULT_EXTENSIONS = new Set('css js png svg jpg ico woff2 gif ttf woff eot otf tts jpeg 7z mp3 mp4'.split(' '));
const HOUR = 3600000;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 256;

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

function bypass({ req, search, revalidate }) {
  if (revalidate || search) return true;
  if (req.method !== 'GET' && req.method !== 'HEAD') return true;
  const headers = req.headers;
  if (headers.range) return true;
  return (
    /\b(?:no-cache|no-store|max-age\s*=\s*0)\b/i.test(headers['cache-control']) || /\bno-cache\b/i.test(headers.pragma)
  );
}

function cacheFor(portal) {
  const eligible = extensions(portal);
  const files = new Map();
  let bytes = 0;
  function remove(asset) {
    bytes -= files.get(asset).body.byteLength;
    files.delete(asset);
  }
  return async (asset, name, now, read) => {
    const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
    if (!eligible.has(ext)) return origin(read);
    const entry = files.get(asset);
    if (entry) {
      const age = now - entry.created;
      if (age >= 0 && age < HOUR)
        return { body: entry.body, headers: { 'x-cache': 'TCP_HIT', age: String(Math.floor(age / 1000)) } };
      remove(asset);
    }
    const body = await read();
    // Another miss may already have filled this entry while the provider read was pending.
    if (body.byteLength <= MAX_BYTES && !files.has(asset)) {
      while (files.size >= MAX_FILES || bytes + body.byteLength > MAX_BYTES) remove(files.keys().next().value);
      files.set(asset, { body, created: now });
      bytes += body.byteLength;
    }
    return { body };
  };
}

const origin = async (read) => ({ body: await read() });

// A source reload or setting override replaces the portal object. An in-flight read can populate
// only its own generation. A separate simulator never shares these bytes.
export function createWebFileCdn() {
  const sites = new WeakMap();
  return (portal, asset, name, request) => {
    const observed = portal.observed;
    if (observed?.contentDeliveryNetwork !== 'enabled') return { read: origin };
    if (observed.siteVisibility !== 'public' || privateRequest(request)) return { read: origin, private: true };
    if (bypass(request)) return { read: origin };
    if (!sites.has(portal)) sites.set(portal, cacheFor(portal));
    const lookup = sites.get(portal);
    return { read: (load) => lookup(asset, name, request.now, load) };
  };
}
