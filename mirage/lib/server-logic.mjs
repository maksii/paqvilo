import { randomUUID } from 'node:crypto';

/**
 * Server logic (powerpagecomponent type 35, adx_serverlogic) is imported with its web roles and
 * code file (lib/importer.mjs serverLogics). Execution requires an explicit trusted pack
 * registration (lib/exported-operations.mjs). Calls are never forwarded to a live site.
 *
 * With observed.serverLogicResponse `local`, unregistered calls to /_api/serverlogics/<name> receive this fallback. The
 * default `hosted` mode answers in the envelope of a hosted site (server.mjs hostedServerLogicCall) and records the
 * same diagnostic for a missing name:
 *
 * - 501 when the export has an active server logic record with that name (case-insensitive), 404 when
 *   it has none or a deactivated one;
 * - the response envelope of server logic calls, camelCase as Microsoft's samples receive it
 *   ({ requestId, success, serverLogicName, data, error }), with success false, data null
 *   and error { code, message };
 * - an x-sim-route: server-logic-unsupported header.
 *
 * A /_sim endpoint configured for the same path (Endpoints) answers instead, so a page can be
 * exercised with a mocked server logic response.
 */
const SERVER_LOGIC_PATH = /^\/_api\/serverlogics\/([^/]+)\/?$/i;

/** Whether server logic answers as a hosted site does: observed.serverLogicResponse is `hosted` unless it says `local`. */
export const hostedServerLogicResponse = (observed) => observed?.serverLogicResponse !== 'local';

/** The server logic name a request path calls, or null. */
export function serverLogicName(pathname) {
  const match = SERVER_LOGIC_PATH.exec(String(pathname ?? ''));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/** { status, headers, body, diagnostic } of the unsupported answer for a server logic call. */
export function serverLogicUnsupported(portal, name, method = 'GET') {
  const record =
    (portal?.serverLogics ?? []).find((item) => String(item.name ?? '').toLowerCase() === String(name).toLowerCase()) ??
    null;
  const status = record ? 501 : 404;
  const code = record ? 'ServerLogicNotSupportedLocally' : 'ServerLogicNotFound';
  const message = record
    ? `Server logic "${record.name}" has no active local handler. Register it in a trusted project pack or configure a local mock response. Calls are not forwarded to a live site.`
    : `The export has no active server logic named "${name}".`;
  return {
    status,
    headers: { 'x-sim-route': 'server-logic-unsupported', 'cache-control': 'no-store' },
    body: {
      requestId: randomUUID(),
      success: false,
      serverLogicName: record?.name ?? name,
      data: null,
      error: { code, message },
    },
    diagnostic: {
      code: record ? 'SERVER_LOGIC_UNSUPPORTED' : 'SERVER_LOGIC_NOT_FOUND',
      name: record?.name ?? name,
      method: String(method).toUpperCase(),
      message,
    },
  };
}

// Power Pages treats everything after the slash as the name, including a trailing slash.
// Keep the original request spelling for the envelope even when lookup ignores case.
export function hostedLogicName(pathname) {
  const prefix = '/_api/serverlogics/';
  if (!pathname.toLowerCase().startsWith(prefix)) return null;
  const suffix = pathname.slice(prefix.length);
  try {
    return decodeURIComponent(suffix);
  } catch {
    return suffix;
  }
}

// Repeated query parameters are grouped under their first spelling (sl-dec21 demo reads).
export function hostedLogicQuery(params) {
  const groups = new Map();
  for (const [key, value] of params) {
    const lower = key.toLowerCase();
    if (!groups.has(lower)) groups.set(lower, { key, values: [] });
    groups.get(lower).values.push(value);
  }
  return Object.fromEntries([...groups.values()].map(({ key, values }) => [key, values.join(',')]));
}

// System.Text.Json default encoder escapes HTML-sensitive characters and non-ASCII UTF-16
// units. Consume backslash pairs together so an escaped backslash never eats a closing quote.
export function hostedLogicText(body) {
  return JSON.stringify(body).replaceAll(/\\.|[&'<>+\x60\x7f-\uffff]/g, (match) => {
    if (match === String.raw`\"`) return String.raw`\u0022`;
    if (match.length > 1) return match;
    return String.raw`\u` + match.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
  });
}

/**
 * A failure of the hosted connector. `Headers: null` is recorded for failed reads (list-zt-other section 3, two runs). It is
 * not recorded for a failed write or custom API: they use the same shape by assumption.
 */
export function hostedDataverseFailure(status, method, target, error) {
  const reason = JSON.stringify({ error });
  return {
    StatusCode: status,
    Body: null,
    IsSuccessStatusCode: false,
    ReasonPhrase: reason,
    ServerError: true,
    ServerErrorMessage: `Error executing ${method} request to '${target}': ${reason}`,
    Headers: null,
  };
}

/** A fault inside the portal: the reason is the status text, and only the message says what failed. */
export function hostedPortalFault(method, target, message) {
  return {
    StatusCode: 500,
    Body: null,
    IsSuccessStatusCode: false,
    ReasonPhrase: 'Internal Server Error',
    ServerError: true,
    ServerErrorMessage: `Error executing ${method} request to '${target}': ${message}`,
    Headers: null,
  };
}

const missingRecord = { code: '9004010D', message: 'Common Data Service error occurred.' };
const unexpected = { code: '9004010A', message: 'An unexpected error occurred while processing the request' };

export function hostedCustomApiFailure(status, verb, url, table) {
  if (status === 404) return hostedDataverseFailure(status, verb, url, missingRecord);
  if (status === 403) {
    const denial = { code: '90040103', message: `You don’t have permission to create records for ${table} table.` };
    return hostedDataverseFailure(status, verb, url, {
      ...denial,
      innererror: { ...denial, type: 'EntityPermissionCreateIsMissing' },
    });
  }
  if (status === 500) return hostedPortalFault(verb, url, 'Object reference not set to an instance of an object.');
  return hostedDataverseFailure(400, verb, url, {
    ...unexpected,
    innererror: { ...unexpected, type: 'UnexpectedError' },
  });
}

export function hostedMissingRow(message) {
  return hostedDataverseFailure(404, 'GET', `${message.entitySet}(${message.id})`, missingRecord);
}

// On both create and update the portal publishes two different links to the same row.
export function serverLogicWriteHeaders(message, id, siteUrl, hosted) {
  const headers = {};
  if (id != null && message.kind !== 'delete') {
    const resource = `${message.entitySet}(${id})`;
    const origin = siteUrl ? new URL(siteUrl).origin : '';
    if (hosted) headers.Location = origin + '/_api/' + resource;
    headers.entityId = String(id);
    if (hosted) headers['OData-EntityId'] = origin + '/api/data/v9.1/' + resource;
  }
  if (hosted)
    Object.assign(headers, {
      'x-ms-cds-service-request-id': randomUUID(),
      Allow: 'OPTIONS, GET, HEAD, POST',
      'Content-Type': 'text/html; charset=utf-8',
      Expires: '-1',
    });
  return headers;
}
