import { assertKnownOptions } from '../lib/known-options.mjs';
import { randomUUID } from 'node:crypto';
import { cookieJar } from './cookie-jar.mjs';
import { runtimeOrigin } from './runtime-origin.mjs';
import { requiredArgument } from '../lib/required-argument.mjs';
import { runtimeFailure } from './transport-failure.mjs';

const failure = (message, code, status) => Object.assign(new Error(message), { code, ...(status ? { status } : {}) });
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const publicSession = (value) =>
  Object.fromEntries(Object.entries(value ?? {}).filter(([key]) => !['cookie', 'csrf'].includes(key)));
// The body stream of a response with its failures named. It takes the response's own stream at the first read only, so a
// caller that merely looks at body still reads it with text() or clones the response.
function namedStream(ownBody, named) {
  let reader;
  return new ReadableStream({
    type: 'bytes',
    async pull(controller) {
      reader ??= ownBody().getReader();
      const { done, value } = await reader.read().catch((error) => named(error, true));
      if (!done) return controller.enqueue(value);
      controller.close();
      controller.byobRequest?.respond(0);
    },
    cancel: (reason) => (reader ?? ownBody()).cancel(reason),
  });
}

// Reading the body is part of the request: a connection lost or a deadline passed there is named the same way, however
// the caller reads it.
function nameBodyFailures(response, named) {
  for (const read of ['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text']) {
    const original = response[read]?.bind(response);
    if (original) response[read] = () => original().catch((error) => named(error, true));
  }
  const clone = response.clone?.bind(response);
  if (clone) response.clone = () => nameBodyFailures(clone(), named);
  const owner = Object.getPrototypeOf(response);
  if (owner && 'body' in owner) {
    const ownBody = () => Reflect.get(owner, 'body', response);
    let stream;
    Object.defineProperty(response, 'body', {
      configurable: true,
      enumerable: true,
      get() {
        if (!ownBody()) return null;
        stream ??= namedStream(ownBody, named);
        return stream;
      },
    });
  }
  return response;
}

/**
 * The JSON of an answer. Another body is an error that says what answered `request`, without repeating the body: a
 * page can hold personal data.
 */
async function jsonOf(response, request, code) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (error) {
    const { status } = response;
    const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim() || 'no content type';
    const answer = text ? `${contentType}, which is not JSON` : 'an empty body instead of JSON';
    throw Object.assign(new Error(`${request} answered HTTP ${status} with ${answer}.`, { cause: error }), {
      code,
      status,
    });
  }
}

function portalRoute(origin, route) {
  if (
    typeof route !== 'string' ||
    !route.startsWith('/') ||
    route.startsWith('//') ||
    // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
    /[\\\u0000-\u001f\u007f]/.test(route)
  )
    throw failure('Portal request requires a site-relative path.', 'InvalidPortalRoute');
  const url = new URL(route, origin);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    throw failure('Portal path has invalid encoding.', 'InvalidPortalRoute');
  }
  if (
    url.origin !== origin ||
    url.hash ||
    // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
    /[\\\u0000-\u001f\u007f]/.test(pathname) ||
    /^\/(?:_sim|__sim|_setup)(?:\/|$)/i.test(pathname)
  )
    throw failure('Portal clients cannot request administration or external routes.', 'InvalidPortalRoute');
  return url.href;
}

/** What a visitor of a given runtime takes. */
export const VISITOR_OPTIONS = Object.freeze(['contactId', 'roles', 'id', 'timeoutMs', 'signal']);

// The options of fetch, with those that Node.js adds.
const FETCH_OPTIONS = [
  'method',
  'headers',
  'body',
  'signal',
  'redirect',
  'cache',
  'credentials',
  'integrity',
  'keepalive',
  'mode',
  'priority',
  'referrer',
  'referrerPolicy',
  'window',
  'duplex',
  'dispatcher',
];

/** A cookie-isolated HTTP visitor for an existing loopback Mirage runtime.
 * Membership roles remain source-derived unless explicitly overridden. The
 * private cookie is never returned in session descriptions or matrix reports.
 * This client never starts a runtime, changes the configured persona, or retries
 * a request whose mutation may already have committed. */
export async function createPortalSession(
  {
    origin,
    contactId,
    roles,
    id = randomUUID(),
    fetchImpl = globalThis.fetch,
    timeoutMs = 30000,
    signal,
    ...unknown
  } = requiredArgument('createPortalSession({ origin })', 'an options object with the runtime origin'),
) {
  assertKnownOptions('createPortalSession(options)', unknown, [
    'origin',
    'contactId',
    'roles',
    'id',
    'fetchImpl',
    'timeoutMs',
    'signal',
  ]);
  origin = runtimeOrigin(origin);
  if (
    typeof id !== 'string' ||
    !id ||
    id.length > 160 ||
    typeof fetchImpl !== 'function' ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 0 ||
    timeoutMs > 300000
  )
    throw failure('Portal session requires a bounded identity label and timeout.', 'InvalidPortalSession');
  // timeoutMs 0 sets no client deadline, as for connectRuntime: the caller's signal alone ends a request then. A caller
  // that waits for real work (a test under its runner's own guard) uses it, so a busy host never fails a request.
  const clientDeadline = () => (timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null);
  const cookies = cookieJar();
  let csrf = '',
    active = 0,
    changing = false,
    closed = false;
  const check = () => {
    if (closed) throw failure('Portal session is closed.', 'PortalSessionClosed');
  };
  // One request under the client deadline and the caller's signals, with transport failures named.
  const send = async (url, init, callers) => {
    const deadline = clientDeadline();
    const named = (error, reading) => {
      throw runtimeFailure(error, { origin, deadline, timeoutMs, signals: callers, reading });
    };
    const signals = [deadline, ...callers].filter(Boolean);
    let response;
    try {
      // Awaited rather than chained: a caller's fetchImpl may answer with a plain Response.
      response = await fetchImpl(url, { ...init, signal: AbortSignal.any(signals) });
    } catch (error) {
      named(error);
    }
    return nameBodyFailures(response, named);
  };
  const transport = async (url, init = {}) => {
    const headers = new Headers(init.headers),
      method = String(init.method ?? 'GET').toUpperCase();
    if (!methods.has(method)) throw failure('Unsupported portal request method.', 'InvalidPortalMethod');
    if (
      headers.has('cookie') ||
      headers.has('authorization') ||
      headers.has('x-sim-csrf') ||
      headers.has('x-paqvilo-local-only')
    )
      throw failure('Session identity and local-only controls are owned by the client.', 'SessionHeaderOverride');
    const cookie = cookies.header(url);
    if (cookie) headers.set('cookie', cookie);
    headers.set('x-paqvilo-local-only', 'true');
    const response = await send(url, { ...init, method, headers, redirect: 'manual' }, [signal, init.signal]);
    cookies.accept(response, url);
    return response;
  };
  const administration = async (route, { method = 'GET', body } = {}) => {
    const headers = {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' ? { 'x-sim-csrf': csrf } : {}),
    };
    // Administration's CSRF header is internal, separate from arbitrary portal headers.
    const url = `${origin}/_sim/api${route}`,
      cookie = cookies.header(url),
      response = await send(
        url,
        {
          method,
          headers: { ...headers, ...(cookie ? { cookie } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          redirect: 'error',
        },
        [signal],
      );
    const value = await jsonOf(response, 'The local session control', 'PortalSessionControlFailed');
    if (!response.ok) {
      const message = value?.error?.message;
      const detail = message ? `: ${message}` : '.';
      throw failure(
        `Local session control failed with HTTP ${response.status}${detail}`,
        value?.error?.code ?? 'PortalSessionControlFailed',
        response.status,
      );
    }
    cookies.accept(response, url);
    return value;
  };
  const change = async (fn) => {
    check();
    if (active || changing)
      throw failure("Wait for this visitor's requests before changing its identity.", 'PortalSessionBusy', 409);
    changing = true;
    try {
      return publicSession(await fn());
    } finally {
      changing = false;
    }
  };
  // Session controls need the current transport modes and CSRF token, not a
  // verification snapshot and a walk of every implementation file.
  const state = await administration('/status?summary=1');
  if (state.mode === 'live' || state.pageMode === 'live')
    throw failure('Portal session automation requires a local Mirage runtime.', 'LocalRuntimeRequired', 409);
  csrf = state.csrf;
  if (typeof csrf !== 'string' || !csrf)
    throw failure('Local runtime did not provide session controls.', 'PortalSessionControlUnavailable');
  const client = Object.freeze({
    id,
    origin,
    session: () => {
      check();
      if (changing) throw failure("This visitor's identity change is still pending.", 'PortalSessionBusy', 409);
      active++;
      return administration('/session')
        .then(publicSession)
        .finally(() => {
          active--;
        });
    },
    async witness({ tables, ...extra } = {}) {
      assertKnownOptions('session.witness(options)', extra, ['tables']);
      check();
      if (changing) throw failure("This visitor's identity change is still pending.", 'PortalSessionBusy', 409);
      active++;
      try {
        return await administration(
          `/verification-witness?tables=${encodeURIComponent(Array.isArray(tables) ? tables.join(',') : '')}`,
        );
      } finally {
        active--;
      }
    },
    async signIn(nextContactId, { roles: nextRoles, ...extra } = {}) {
      assertKnownOptions('session.signIn(contactId, options)', extra, ['roles']);
      return change(() =>
        administration('/session/sign-in', {
          method: 'POST',
          body: { contactId: nextContactId, ...(nextRoles !== undefined ? { roles: nextRoles } : {}) },
        }),
      );
    },
    signOut: () => change(() => administration('/session/sign-out', { method: 'POST', body: {} })),
    setRoles: (nextRoles) =>
      change(() => administration('/session/roles', { method: 'POST', body: { roles: nextRoles } })),
    async request(route, init = {}) {
      assertKnownOptions('session.request(route, init)', init, FETCH_OPTIONS);
      check();
      if (changing) throw failure("This visitor's identity change is still pending.", 'PortalSessionBusy', 409);
      const url = portalRoute(origin, route),
        method = String(init.method ?? 'GET').toUpperCase();
      active++;
      try {
        const headers = new Headers(init.headers);
        if (
          !['GET', 'HEAD', 'OPTIONS'].includes(method) &&
          new URL(url).pathname.startsWith('/_api/') &&
          !headers.has('__requestverificationtoken')
        )
          headers.set('__RequestVerificationToken', csrf);
        return await transport(url, { ...init, headers });
      } finally {
        active--;
      }
    },
    async json(route, options = {}) {
      assertKnownOptions('session.json(route, init)', options, FETCH_OPTIONS);
      const { body, ...init } = options;
      const headers = new Headers(init.headers);
      if (body !== undefined) headers.set('content-type', 'application/json');
      const method = String(init.method ?? 'GET').toUpperCase();
      const response = await client.request(route, {
        ...init,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return {
        status: response.status,
        // The trace (runtime.trace.tree, audit({ traceId })) and the audit entry (audit({ correlationId })) of the request.
        traceId: response.headers.get('x-trace-id'),
        auditId: response.headers.get('x-sim-trace-id'),
        body:
          response.status === 204
            ? null
            : await jsonOf(response, `${method} ${new URL(route, origin).pathname}`, 'PortalResponseNotJson'),
      };
    },
    close() {
      check();
      if (active || changing)
        throw failure("Wait for this visitor's requests before closing it.", 'PortalSessionBusy', 409);
      cookies.clear();
      csrf = '';
      closed = true;
    },
    toJSON: () => ({ id, origin }),
  });
  if (contactId !== undefined) await client.signIn(contactId, { roles });
  else if (roles !== undefined) throw failure('Role overrides require an explicit contact.', 'InvalidPortalSession');
  return client;
}
