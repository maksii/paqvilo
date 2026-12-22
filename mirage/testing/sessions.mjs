import { assertKnownOptions } from '../lib/known-options.mjs';
import { randomUUID } from 'node:crypto';
import { runtimeOrigin } from './runtime.mjs';
import { requiredArgument } from '../lib/required-argument.mjs';
import { runtimeFailure } from './transport-failure.mjs';

const failure = (message, code, status) => Object.assign(new Error(message), { code, ...(status ? { status } : {}) });
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const publicSession = (value) =>
  Object.fromEntries(Object.entries(value ?? {}).filter(([key]) => !['cookie', 'csrf'].includes(key)));
function cookieOptions(attributes) {
  return new Map(
    attributes.map((attribute) => {
      const index = attribute.indexOf('=');
      return index < 0
        ? [attribute.trim().toLowerCase(), '']
        : [attribute.slice(0, index).trim().toLowerCase(), attribute.slice(index + 1).trim()];
    }),
  );
}

function acceptCookie(entry, target, cookies) {
  const [pair, ...attributes] = entry.split(';'),
    at = pair.indexOf('=');
  if (at < 1 || pair.length > 16384) return;
  const name = pair.slice(0, at).trim(),
    value = pair.slice(at + 1).trim();
  if (!/^[!#$%&'*+.^_`|~\da-z-]+$/i.test(name)) return;
  const options = cookieOptions(attributes);
  if (
    options.has('secure') ||
    (options.has('domain') && options.get('domain').replace(/^\./, '').toLowerCase() !== target.hostname.toLowerCase())
  )
    return;
  const defaultPath = target.pathname.slice(0, target.pathname.lastIndexOf('/')) || '/',
    path = options.get('path')?.startsWith('/') ? options.get('path') : defaultPath,
    key = name + '|' + path;
  const maxAge =
    options.has('max-age') && /^-?\d+$/.test(options.get('max-age')) ? Number(options.get('max-age')) : null;
  let expires;
  if (maxAge !== null) expires = Date.now() + maxAge * 1000;
  else if (options.has('expires')) expires = Date.parse(options.get('expires'));
  else expires = null;
  if (expires !== null && expires <= Date.now()) {
    cookies.delete(key);
    return;
  }
  if (cookies.size >= 64 && !cookies.has(key))
    throw failure('Portal visitor exceeded its cookie bound.', 'PortalCookieLimit');
  cookies.set(key, { name, value, path, expires: Number.isFinite(expires) ? expires : null });
}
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
  const cookies = new Map();
  let csrf = '',
    active = 0,
    changing = false,
    closed = false;
  const cookieHeader = (url) => {
    const now = Date.now(),
      pathname = new URL(url).pathname;
    for (const [key, item] of cookies) if (item.expires !== null && item.expires <= now) cookies.delete(key);
    return [...cookies.values()]
      .filter(
        (item) => pathname === item.path || pathname.startsWith(item.path.endsWith('/') ? item.path : item.path + '/'),
      )
      .sort((a, b) => b.path.length - a.path.length)
      .map((item) => `${item.name}=${item.value}`)
      .join('; ');
  };
  const acceptCookies = (response, url) => {
    const returned = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie')].filter(Boolean),
      target = new URL(url);
    for (const entry of returned) acceptCookie(entry, target, cookies);
  };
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
    const cookie = cookieHeader(url);
    if (cookie) headers.set('cookie', cookie);
    headers.set('x-paqvilo-local-only', 'true');
    const response = await send(url, { ...init, method, headers, redirect: 'manual' }, [signal, init.signal]);
    acceptCookies(response, url);
    return response;
  };
  const administration = async (route, { method = 'GET', body } = {}) => {
    const headers = {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' ? { 'x-sim-csrf': csrf } : {}),
    };
    // Administration's CSRF header is internal, separate from arbitrary portal headers.
    const url = `${origin}/_sim/api${route}`,
      cookie = cookieHeader(url),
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
    const value = await response.json();
    if (!response.ok)
      throw failure(
        `Local session control failed with HTTP ${response.status}.`,
        value?.error?.code ?? 'PortalSessionControlFailed',
        response.status,
      );
    acceptCookies(response, url);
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
    async witness({ tables } = {}) {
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
    signIn: (nextContactId, { roles: nextRoles } = {}) =>
      change(() =>
        administration('/session/sign-in', {
          method: 'POST',
          body: { contactId: nextContactId, ...(nextRoles !== undefined ? { roles: nextRoles } : {}) },
        }),
      ),
    signOut: () => change(() => administration('/session/sign-out', { method: 'POST', body: {} })),
    setRoles: (nextRoles) =>
      change(() => administration('/session/roles', { method: 'POST', body: { roles: nextRoles } })),
    async request(route, init = {}) {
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
    async json(route, { body, ...init } = {}) {
      const headers = new Headers(init.headers);
      if (body !== undefined) headers.set('content-type', 'application/json');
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
        body: response.status === 204 ? null : await response.json(),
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
