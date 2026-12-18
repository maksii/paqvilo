// The Web API version segment of a request path, read as the service reads it before any route.
import { JSON_CONTENT_TYPE, VERSIONS } from './dataverse-odata.mjs';

const API_ROOT = /^\/api\/data(?:\/([^/]*))?/i;
const VERSION_SHAPE = /^v\d+\.\d+$/i;

/**
 * What the service makes of the version segment of an /api/data path: null when the path is not under /api/data or names a
 * version it serves (in any letter case), otherwise { problem } with 'missing' (no segment), 'unavailable' (a v<major>.<minor>
 * it does not serve) or 'unreadable' (any other segment), and the segment as written (undefined after a root without its slash).
 */
export function apiVersionProblem(pathname) {
  const match = API_ROOT.exec(String(pathname ?? ''));
  if (!match) return null;
  const segment = match[1];
  if (!segment) return { problem: 'missing', segment };
  if (!VERSION_SHAPE.test(segment)) return { problem: 'unreadable', segment };
  return VERSIONS.includes(segment.toLowerCase()) ? null : { problem: 'unavailable', segment };
}

/** The 501 a version the service does not serve answers, at the top level and inside a $batch part (live cov2-cross). */
export const unavailableVersionBody = (segment) => ({
  error: { code: '0x8006088a', message: `Requested API Version '${segment}' is not available` },
});

/**
 * The answer to a version problem for a known caller (live cov2-cross version-unknown-v93, version-api-data-root,
 * version-missing, version-bare-v9): an unavailable version is a 501 envelope, a missing one the framework's 400 message, and
 * an unreadable one an empty 500 page that is written before the service meters or identifies the request.
 */
export function apiVersionAnswer({ problem, segment }) {
  if (problem === 'unavailable')
    return {
      status: 501,
      headers: { 'Content-Type': JSON_CONTENT_TYPE },
      body: unavailableVersionBody(segment),
    };
  // Without the slash after the root the 400 is not metered either (live cov2-cross version-api-data-root.noslash).
  if (problem === 'missing')
    return {
      status: 400,
      ...(segment === undefined ? { unmetered: true } : {}),
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'OData-Version': null,
        ...(segment === undefined ? { 'x-ms-dop-hint': null } : {}),
      },
      body: {
        Message:
          'Requested API Version must be provided.  Please provide in the format /api/data/v<Major>.<Minor>/ (example: /api/data/v7.2/)',
      },
    };
  return {
    status: 500,
    unmetered: true,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'OData-Version': null,
      REQ_ID: null,
      'x-ms-dop-hint': null,
    },
    body: '',
  };
}
