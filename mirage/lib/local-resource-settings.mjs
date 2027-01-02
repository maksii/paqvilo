// The setting `localResources`: its check and the well-known services a stand-in answers. Reading a configuration loads
// this module alone; lib/local-resources.mjs adds the rewriting of a rendered document, which parses HTML.
import path from 'node:path';
import { isLoopbackUrl } from './loopback-url.mjs';

const MAX_ENTRIES = 200;

// Well-known public services that `standIn` answers locally, as host and path prefixes. A script of these addresses gets
// the named one of TELEMETRY_SCRIPTS. The Application Insights loader knows all of its hosts, and tries the next one when
// the SDK does not load. Pages only frame the report services: nothing in the page waits for their content.
export const STAND_INS = {
  telemetry: {
    'js.monitor.azure.com/': 'application-insights',
    'js.cdn.applicationinsights.io/': 'application-insights',
    'js.cdn.monitor.azure.com/': 'application-insights',
    'js0.cdn.applicationinsights.io/': 'application-insights',
    'js0.cdn.monitor.azure.com/': 'application-insights',
    'js2.cdn.applicationinsights.io/': 'application-insights',
    'js2.cdn.monitor.azure.com/': 'application-insights',
    'az416426.vo.msecnd.net/': 'application-insights',
    'www.googletagmanager.com/': '',
    'www.google-analytics.com/': 'google-analytics',
    'ssl.google-analytics.com/': 'google-analytics',
    'www.clarity.ms/': 'clarity',
  },
  'report-embed': {
    'app.powerbi.com/reportEmbed': '',
    'app.powerbi.com/dashboardEmbed': '',
    'app.powerbi.com/rdlEmbed': '',
    'app.powerbi.com/view': '',
  },
};
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function externalUrl(value, label) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new Error(`${label} must be an absolute HTTP(S) URL without credentials or fragment`);
  if (isLoopbackUrl(url.href)) throw new Error(`${label} must be an external URL`);
  return url.href;
}

function resourceFile(value, label, base) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a file path`);
  if (!base || path.isAbsolute(value)) return value;
  const file = path.resolve(base, value);
  if (path.relative(base, file).split(path.sep)[0] === '..')
    throw new Error(`${label} must stay inside the folder of its configuration file, or be an absolute path`);
  return file;
}

/**
 * Checks `localResources`: `{ url, file, contentType }` maps one URL, `{ standIn }` answers a well-known service quietly,
 * `{ standIn: none }` answers none.
 */
export function localResourceSettings(value, label = 'localResources', base = undefined) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_ENTRIES)
    throw new Error(`${label} must be an array of at most ${MAX_ENTRIES} entries`);
  return value.map((entry, index) => {
    const field = `${label}[${index}]`;
    const keys = isPlainObject(entry) ? Object.keys(entry) : [];
    if (keys.length === 1 && keys[0] === 'standIn') {
      if (entry.standIn !== 'none' && !Object.hasOwn(STAND_INS, entry.standIn))
        throw new Error(`${field}.standIn must be ${Object.keys(STAND_INS).join(' or ')}, or none`);
      if (entry.standIn === 'none' && value.some((other) => other?.standIn && other.standIn !== 'none'))
        throw new Error(`${field}.standIn none cannot be listed with another stand-in`);
      return { standIn: entry.standIn };
    }
    if (!keys.length || keys.some((key) => !['url', 'file', 'contentType'].includes(key)))
      throw new Error(`${field} must be { url, file, contentType } or { standIn }`);
    if (entry.contentType !== undefined && !/^[\w.+-]+\/[\w.+-]+(?:; ?charset=[\w-]+)?$/.test(entry.contentType))
      throw new Error(`${field}.contentType must be a content type such as text/html`);
    return {
      url: externalUrl(entry.url, `${field}.url`),
      file: resourceFile(entry.file, `${field}.file`, base),
      ...(entry.contentType && { contentType: entry.contentType }),
    };
  });
}
