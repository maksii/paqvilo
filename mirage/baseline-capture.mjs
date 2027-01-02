import { ensureCaptureDestination } from './baseline-paths.mjs';
// Baseline capture: one self-contained page runner executes a scripted scenario on a Playwright
// page and collects raw evidence (ordered requests and responses, settled DOM, element inventory,
// console, screenshot). The runner has no imports so the same source can run inside a browser
// bridge sandbox (the user's signed-in profile) or in-process against a local Mirage. Redaction
// and file writing happen in this process: tokens are never written, query values are redacted.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { redactUrl, normalizeText } from './lib/parity-evidence.mjs';
import { redactCaptureControlEvidence, redactCaptureControlText } from './lib/capture-control-redaction.mjs';

const SIGN_IN_MARKERS = Object.freeze([
  'form#loginForm',
  "form[action*='/SignIn']",
  "[action*='login.microsoftonline']",
  '.login-heading-section',
  "#SubmitButton[value='Sign in']",
]);

/** Preserve surrounding markup/JSON and URL paths while removing query values. */
export function redactEmbeddedQueryValues(text) {
  return String(text ?? '').replace(/(?:https?:)?(?:\/|\\\/){2}[^\s<>"'`]+|\/(?!\/)[^\s<>"'`]*/gi, (raw) => {
    let end = raw.length;
    while (end > 0 && '),.;]}'.includes(raw[end - 1])) end--;
    const ending = raw.slice(end);
    const body = ending ? raw.slice(0, -ending.length) : raw;
    const escapedSlashes = body.includes(String.raw`\/`);
    const separator = /&(?:amp;|#0*38;|#x0*26;)|\\u0026/i.exec(body)?.[0];
    const plain = body.replaceAll(String.raw`\/`, '/').replace(/&(?:amp;|#0*38;|#x0*26;)|\\u0026/gi, '&');
    const question = plain.indexOf('?');
    if (question < 0) return raw;
    try {
      new URL(plain, 'https://redaction.invalid');
    } catch {
      return raw;
    }
    const hash = plain.indexOf('#', question);
    const query = plain.slice(question + 1, hash < 0 ? plain.length : hash);
    const fragment = hash < 0 ? '' : plain.slice(hash);
    const safe = query
      .split('&')
      .map((part) => {
        const equals = part.indexOf('=');
        if (equals < 0) return part;
        const redacted = redactUrl('https://redaction.invalid/?' + part, { keepPaging: true });
        return part.slice(0, equals + 1) + redacted.slice(redacted.lastIndexOf('=') + 1);
      })
      .join(separator ?? '&');
    const result = plain.slice(0, question + 1) + safe + fragment;
    return (escapedSlashes ? result.replaceAll('/', String.raw`\/`) : result) + ending;
  });
}

function redactCaptureQueryValues(value) {
  if (typeof value === 'string') return redactEmbeddedQueryValues(value);
  if (Array.isArray(value)) return value.map(redactCaptureQueryValues);
  if (value && typeof value === 'object') {
    const result = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        key === 'screenshot' || key === 'bodyHashInput' ? item : redactCaptureQueryValues(item),
      ]),
    );
    if (typeof value.body === 'string' && redactTokens(value.body) !== value.body) {
      result.body = redactTokens(value.body);
      delete result.bodyHashInput;
      result.bodyHashProvenance = 'redacted-text-sha256';
    }
    return result;
  }
  return value;
}

const TOKEN_HEADERS = new Set([
  'cookie',
  'set-cookie',
  'authorization',
  'proxy-authorization',
  'x-csrf-token',
  '__requestverificationtoken',
  'x-ms-file-continuation-token',
  'x-ms-request-id',
  'x-request-id',
  'request-id',
  'x-azure-ref',
  'x-cache',
]);
const TOKEN_FIELDS =
  /(__RequestVerificationToken|__VIEWSTATE(?:GENERATOR)?|__EVENTVALIDATION|__CMSCsrfToken|__RequestVerificationToken_[\w-]+)=[^&]*/g;
const TOKEN_ATTRIBUTES =
  /(name="?(?:__RequestVerificationToken|__VIEWSTATE(?:GENERATOR)?|__EVENTVALIDATION)"?[^>]*value=")[^"]*(")/g;
const sha = (value) => createHash('sha256').update(value).digest('hex');

/** Replace per-session tokens in text bodies and markup with a stable placeholder. */
export function redactTokens(text) {
  return (
    redactEmbeddedQueryValues(redactCaptureControlText(text))
      .replace(TOKEN_FIELDS, '$1={token}')
      .replace(TOKEN_ATTRIBUTES, '$1{token}$2')
      // The same fields in a multipart postback (forms with a file control): name="…" header line, blank line, value.
      .replace(
        /(name="(?:__RequestVerificationToken|__VIEWSTATE(?:GENERATOR)?|__EVENTVALIDATION|__CMSCsrfToken)"\r?\n\r?\n)[^\r\n]*/g,
        '$1{token}',
      )
      .replace(/("__RequestVerificationToken"\s*:\s*")[^"]*(")/g, '$1{token}$2')
      // Upload continuation tokens (file upload API responses and the bodies that echo them).
      .replace(/((?:File)?ContinuationToken\\{0,2}"\s*:\s*\\{0,2}")[^"\\]{8,}/g, '$1{token}')
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/g, '$1{token}')
  );
}

// Credential-bearing keys (identity callbacks, token responses, SAML and WS-Federation assertions): their values are
// replaced in every recorded request and response body, JSON or form-encoded, at any depth.
const CREDENTIAL_KEYS = new Set(
  [
    'id_token',
    'access_token',
    'refresh_token',
    'client_secret',
    'client_assertion',
    'password',
    'samlresponse',
    'wresult',
    'assertion',
  ].map((key) => key.toLowerCase()),
);
// Flow keys name an OAuth code or state, which an ordinary API body also uses for row columns and error codes. Their
// values are replaced in form-encoded bodies, and in JSON only at the top level of a request body or a token response.
const FLOW_KEYS = new Set(['code', 'state', 'session_state']);
// The OAuth 2.0 token path, on an identity provider or on a local authority that serves the same path.
const TOKEN_ENDPOINT = /\/oauth2\/(?:v2\.0\/)?token$/i;
const CREDENTIAL_PLACEHOLDER = '{token}';
const isCredentialKey = (key) => CREDENTIAL_KEYS.has(String(key).toLowerCase());
const isFlowKey = (key) => FLOW_KEYS.has(String(key).toLowerCase());
const isAnyCredentialKey = (key) => isCredentialKey(key) || isFlowKey(key);
function isTokenEndpoint(url) {
  try {
    return TOKEN_ENDPOINT.test(new URL(url).pathname);
  } catch {
    return false;
  }
}
function parseJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}
// flowKeys: the object is the top level of a body whose flow keys are redacted too.
function redactJsonCredentials(value, flowKeys) {
  if (Array.isArray(value)) return value.map((item) => redactJsonCredentials(item, false));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      isCredentialKey(key) || (flowKeys && isFlowKey(key))
        ? CREDENTIAL_PLACEHOLDER
        : redactJsonCredentials(item, false),
    ]),
  );
}
function decodeFormKey(key) {
  try {
    return decodeURIComponent(key.replaceAll('+', ' '));
  } catch {
    return key;
  }
}
function redactFormCredentials(text) {
  // Spaces in a form body are encoded, so raw whitespace or markup means the text is not a form body.
  if (/[\s<]/.test(text)) return text;
  let changed = false;
  const pairs = text.split('&').map((pair) => {
    const equals = pair.indexOf('=');
    if (equals < 0 || !isAnyCredentialKey(decodeFormKey(pair.slice(0, equals)))) return pair;
    changed = true;
    return pair.slice(0, equals + 1) + CREDENTIAL_PLACEHOLDER;
  });
  return changed ? pairs.join('&') : text;
}
/**
 * Keep the keys and replace each credential value with {token}; a body without credential keys is returned as is.
 * flowKeys: whether the top level of a JSON body also redacts code, state and session_state.
 */
function redactCredentialBody(text, flowKeys) {
  const value = parseJsonObject(text);
  if (value === null) return redactFormCredentials(text);
  const redacted = JSON.stringify(redactJsonCredentials(value, flowKeys));
  return redacted === JSON.stringify(value) ? text : redacted;
}
// A body that carries a credential takes the redacted-text provenance, as a body changed by the token redaction does.
function redactCredentialResponse(response, tokenEndpoint) {
  if (typeof response?.body !== 'string') return response;
  const body = redactCredentialBody(response.body, tokenEndpoint);
  if (body === response.body) return response;
  const result = { ...response, body };
  delete result.bodyHashInput;
  result.bodyHashProvenance = 'redacted-text-sha256';
  return result;
}
function redactCredentialEntry(entry) {
  // A request body's top level always takes the flow keys; a response does so only from a token endpoint.
  const result = { ...entry, response: redactCredentialResponse(entry.response, isTokenEndpoint(entry.url)) };
  if (typeof entry.body === 'string') result.body = redactCredentialBody(entry.body, true);
  return result;
}
// A hidden form input that names a credential keeps its name and loses its value, in every captured DOM. Attribute
// values may be double-quoted, single-quoted or unquoted, in any order and letter case. The attributes of a tag are read
// once, left to right, so text inside another attribute's value is never taken for an attribute.
const QUOTE_CHARACTERS = new Set(['"', "'"]);
const attributeNameEnd = (text, index) => {
  let end = index;
  while (end < text.length && !/[\s=/>]/.test(text[end])) end++;
  return end;
};
const skipSpace = (text, index) => {
  let end = index;
  while (end < text.length && /\s/.test(text[end])) end++;
  return end;
};
// A quoted value ends at its matching quote, or at the end of the text when that quote never closes. An unquoted value
// ends at whitespace or '>'. `next` is the index after the value.
const attributeValue = (text, start) => {
  const quote = QUOTE_CHARACTERS.has(text[start]) ? text[start] : null;
  if (quote) {
    const close = text.indexOf(quote, start + 1);
    const valueEnd = close < 0 ? text.length : close;
    return {
      value: text.slice(start + 1, valueEnd),
      valueStart: start + 1,
      valueEnd,
      quote,
      next: close < 0 ? text.length : close + 1,
    };
  }
  let valueEnd = start;
  while (valueEnd < text.length && !/[\s>]/.test(text[valueEnd])) valueEnd++;
  return { value: text.slice(start, valueEnd), valueStart: start, valueEnd, quote: null, next: valueEnd };
};
// The attribute that starts at `index`. A name without '=' has an empty value and no value span (valueStart -1).
const readAttribute = (text, index) => {
  const nameEnd = attributeNameEnd(text, index);
  const name = text.slice(index, nameEnd).toLowerCase();
  const equals = skipSpace(text, nameEnd);
  if (text[equals] !== '=') {
    return { attribute: { name, value: '', valueStart: -1, valueEnd: -1, quote: null }, next: equals };
  }
  const { next, ...value } = attributeValue(text, skipSpace(text, equals + 1));
  return { attribute: { name, ...value }, next };
};
// The attributes of an '<input' tag, in order. The first occurrence of a name is the one that counts, as in HTML.
function inputAttributes(tag) {
  const attributes = [];
  let index = '<input'.length;
  while (index < tag.length && tag[index] !== '>') {
    if (/[\s/]/.test(tag[index])) {
      index++;
    } else {
      const { attribute, next } = readAttribute(tag, index);
      attributes.push(attribute);
      index = next;
    }
  }
  return attributes;
}
const attributeNamed = (attributes, name) => attributes.find((attribute) => attribute.name === name);
function redactCredentialTag(tag) {
  const attributes = inputAttributes(tag);
  const name = attributeNamed(attributes, 'name')?.value;
  const type = attributeNamed(attributes, 'type')?.value.toLowerCase();
  if (type !== 'hidden' || !name || !isAnyCredentialKey(name)) return tag;
  const value = attributeNamed(attributes, 'value');
  if (!value || value.valueStart < 0) return tag;
  const quoteWidth = value.quote ? 1 : 0;
  const before = tag.slice(0, value.valueStart - quoteWidth);
  return `${before}"${CREDENTIAL_PLACEHOLDER}"${tag.slice(value.valueEnd + quoteWidth)}`;
}
// The '>' that closes the tag whose attributes start at `from`, searched only before `limit` (the next '<input').
// A '>' inside a quoted attribute value does not close the tag, and a quote opens a value only after '=', as in HTML.
// When no '>' outside a quote closes the tag before `limit`, the first '>' before `limit` ends it; -1 when there is none.
function closingBracket(text, from, limit) {
  let quote = null;
  let afterEquals = false;
  let firstBracket = -1;
  for (let index = from; index < limit; index++) {
    const char = text[index];
    if (char === '>' && firstBracket < 0) firstBracket = index;
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '>') {
      return index;
    } else if (afterEquals && (char === '"' || char === "'")) {
      quote = char;
    }
    if (char === '=') afterEquals = true;
    else if (!/\s/.test(char)) afterEquals = false;
  }
  return firstBracket;
}
// Every '<input' starts its own tag and every tag ends before the next '<input', so no input is skipped and the scan
// stays linear: each span between two '<input' starts is read a bounded number of times. A tag with no closing bracket
// before the next '<input' (or the end of the text, for a truncated capture) runs to that limit.
export function redactDomCredentials(html) {
  const text = String(html);
  const starts = /<input\b/gi;
  let output = '';
  let copied = 0;
  let match = starts.exec(text);
  while (match) {
    const from = match.index + match[0].length;
    starts.lastIndex = from;
    const next = starts.exec(text);
    const limit = next ? next.index : text.length;
    const close = closingBracket(text, from, limit);
    const end = close < 0 ? limit : close + 1;
    output += text.slice(copied, match.index) + redactCredentialTag(text.slice(match.index, end));
    copied = end;
    starts.lastIndex = copied;
    match = starts.exec(text);
  }
  return output + text.slice(copied);
}
function redactCredentialEvidence(raw) {
  if (!Array.isArray(raw?.requests)) return raw;
  return { ...raw, requests: raw.requests.map(redactCredentialEntry) };
}

// The capture's own origin (referer, origin, location headers) is reduced to the same `{site}` form the meta uses.
export const siteOriginPlaceholder = (origin) => {
  try {
    const url = new URL(origin);
    return `${url.protocol}//${url.hostname.replace(/^[^.]+/, '{site}')}${url.port ? ':' + url.port : ''}`;
  } catch {
    return null;
  }
};
function redactHeaders(headers, origin = null) {
  const out = {};
  const placeholder = siteOriginPlaceholder(origin);
  for (const [name, value] of Object.entries(headers ?? {})) {
    const key = name.toLowerCase();
    if (TOKEN_HEADERS.has(key)) {
      out[key] =
        key === 'cookie' || key === 'set-cookie'
          ? String(value)
              .split(/,(?=\s*\w+=)|;/)
              .map((part) => part.split('=')[0].trim())
              .filter(Boolean)
              .sort(/* NOSONAR: preserve default string coercion */)
              .join(';')
          : '{token}';
    } else {
      const text = Array.isArray(value) ? value.join(', ') : String(value);
      out[key] = origin && placeholder ? text.split(origin).join(placeholder) : text;
    }
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Self-contained runner. `page` is any Playwright page of the target browser context; the runner
 * opens its own page in that context, guards writes, runs the steps, collects raw evidence, closes
 * its page and returns { summary, raw }. It must not reference module scope (it is stringified).
 * options: { origin, scenario, ids, allowWrites, allowPaths, allowEntitySets, readPosts, signInMarkers, settle, textTypes, maxBody }
 */
/* NOSONAR */ export async function pageRunner(page, options) {
  const {
    origin,
    scenario,
    ids = {},
    allowWrites = false,
    allowPaths = [],
    allowEntitySets = [],
    signInMarkers = [],
    settle: settleDefaults = {},
    maxBody = 2 * 1024 * 1024,
    readPosts = ['^/_services/entity-(?:grid|subgrid)-data.json(?:/|$)', '^/_services/entity-notes/[^/]+$'],
    // Hang guard for the screenshot, in milliseconds; the page's own screenshot deadline is disabled.
    screenshotGuardMs = 240_000,
  } = options;
  const textTypes = new RegExp(
    options.textTypes ??
      String.raw`^(?:text/|application/(?:json|xml|x-www-form-urlencoded|javascript|problem\+json)|.*\+json|.*\+xml)`,
    'i',
  );
  const sleep = (ms) => page.waitForTimeout(ms);
  const resolve = (text) =>
    String(text ?? '').replace(/\{id:([\w.-]+)\}/g, (_, alias) => {
      if (!Object.hasOwn(ids, alias)) throw new Error(`Unknown record alias {id:${alias}}`);
      return String(ids[alias]);
    });
  const context = page.context();
  const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\])$/.test(new URL(origin).hostname);
  const allowWrite = (method, pathname) => {
    // A local runtime's own instrumentation endpoints are not scenario writes.
    if (loopback && pathname.startsWith('/__sim/')) return true;
    // Portal list/grid data is fetched with POST but reads only (entity-grid-data.json and friends).
    if (readPosts.some((pattern) => new RegExp(pattern).test(pathname))) return true;
    if (!allowWrites) return false;
    if (allowPaths.some((pattern) => new RegExp(pattern).test(pathname))) return true;
    const api = /^\/_api\/([^/(]+)/.exec(pathname);
    return Boolean(api && allowEntitySets.includes(api[1]));
  };
  const raw = { requests: [], console: [], pageErrors: [], blockedWrites: [], identityTraffic: [], dialogs: [] };
  const summary = { id: scenario.id, status: 'captured', problems: [], steps: 0, startedAt: new Date().toISOString() };
  const inflight = new Set();
  // Response-body reads the capture owns, by request: settle waits for them. A read of a request still in flight is left
  // to its page, which closes at the end and ends the read.
  const bodyReads = new Map();
  let lastActivity;
  let seq = 0;
  const entries = new Map();
  const sameOrigin = (url) => {
    try {
      return new URL(url).origin === origin;
    } catch {
      return false;
    }
  };
  const identityHosts = /(?:^|\.)login\.microsoftonline\.com$|(?:^|\.)login\.live\.com$|(?:^|\.)b2clogin\.com$/i;
  const hostOf = (value) => {
    try {
      return new URL(value).hostname;
    } catch {
      return '';
    }
  };
  const referrerHost = (request) => hostOf(request.headers().referer) || hostOf(request.headers().origin);
  const isTopLevel = (request) => request.frame()?.parentFrame() === null;
  // Identity traffic is the sign-in flow's own navigations: a provider's form_post back to the portal, a form
  // posted from an identity host, the start of an external challenge, or a top-level navigation to an identity host.
  const isIdentityTraffic = (request, url) => {
    if (!request.isNavigationRequest()) return false;
    if (url.origin !== origin) return identityHosts.test(url.hostname) && isTopLevel(request);
    const headers = request.headers();
    return (
      /^\/signin-[^/]+$/i.test(url.pathname) ||
      /^\/Account\/Login\/ExternalLogin$/i.test(url.pathname) ||
      [headers.referer, headers.origin].some((value) => identityHosts.test(hostOf(value)))
    );
  };
  // Entries name the host only when it is not the portal's own, so portal evidence keeps its {method, path} shape.
  const hostField = (url) => (url.origin === origin ? {} : { host: url.hostname });
  // The guard covers the captured origin: its writes are blocked unless the run allows them. Identity navigations are
  // recorded wherever they go, and every other request to another origin is left to the browser.
  let contextClosed = false;
  // The write the owned page was last refused to navigate with; a later goto replaces the page and clears it.
  let refusedNavigation = null;
  // A route answer can fail because its page or popup closed while the request was in flight. That failure is ignored
  // only when the route's page reports that it is closed, or the context has closed; the decision never reads the
  // error's text. A page that cannot be reached is not treated as closed. Defined here because pageRunner is
  // serialised.
  const routePageClosed = (route) => {
    try {
      return route.request().frame().page().isClosed() === true;
    } catch {
      return false;
    }
  };
  const answerRoute = (route, action) =>
    Promise.resolve(action).catch((error) => {
      if (!routePageClosed(route) && !contextClosed) throw error;
    });
  const guard = async (route) => {
    const request = route.request();
    const method = request.method().toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return answerRoute(route, route.fallback());
    const url = new URL(request.url());
    if (isIdentityTraffic(request, url)) {
      raw.identityTraffic.push({ method, path: url.pathname, ...hostField(url), from: referrerHost(request) });
      return answerRoute(route, route.fallback());
    }
    if (url.origin !== origin || allowWrite(method, url.pathname)) return answerRoute(route, route.fallback());
    raw.blockedWrites.push({ method, path: url.pathname });
    // Only a submission that navigates the owned page itself is refused with 'aborted', which keeps the page. Otherwise the
    // browser loads an error page, and answers the click only once the process of that page runs: late on a busy host.
    if (pageOf(route) !== owned || !request.isNavigationRequest() || !isTopLevel(request))
      return answerRoute(route, route.abort('blockedbyclient'));
    refusedNavigation = method + ' ' + url.pathname;
    return answerRoute(route, route.abort('aborted'));
  };
  // Persistent streams (a local runtime's /__sim/events, EventSource, WebSocket) never finish: not in-flight work, and
  // their bodies are never read to the end.
  const persistent = (request) =>
    /^(?:eventsource|websocket)$/.test(request.resourceType()) || new URL(request.url()).pathname.startsWith('/__sim/');
  const readBody = async (response, entry) => {
    try {
      const buffer = await response.body();
      entry.response.bodyBytes = buffer.length;
      if (entry.response.binary)
        entry.response.base64 = buffer.toString('base64').slice(0, 64) + (buffer.length > 48 ? '…' : '');
      else entry.response.body = buffer.length > maxBody ? null : buffer.toString('utf8');
      if (entry.response.binary || buffer.length > maxBody) entry.response.bodyHashInput = buffer.toString('base64');
    } catch {
      /* redirects and aborted responses expose no body */
    }
  };
  const trackBodyRead = (request, read) => {
    if (persistent(request)) return;
    bodyReads.set(
      request,
      read.then(() => bodyReads.delete(request)),
    );
  };
  // Return a cleanup function that discards provisional observations when ownership cannot be confirmed.
  const observe = (target) => {
    const recorded = [];
    const onRequest = (request) => {
      lastActivity = Date.now();
      if (!sameOrigin(request.url())) return;
      const method = request.method().toUpperCase();
      const entry = {
        seq: ++seq,
        method,
        url: request.url(),
        resourceType: request.resourceType(),
        headers: request.headers(),
        body: method === 'GET' || method === 'HEAD' ? null : (request.postData() ?? ''),
        response: null,
      };
      entries.set(request, entry);
      raw.requests.push(entry);
      recorded.push(request);
      if (!persistent(request)) inflight.add(request);
    };
    const onRequestFailed = (request) => {
      inflight.delete(request);
      const entry = entries.get(request);
      if (entry) entry.response = { status: 0, failure: request.failure()?.errorText || 'failed' };
    };
    const onRequestFinished = (request) => {
      inflight.delete(request);
    };
    const onResponse = (response) => {
      lastActivity = Date.now();
      const entry = entries.get(response.request());
      if (!entry) return;
      const headers = response.headers();
      const contentType = headers['content-type'] || '';
      entry.response = {
        status: response.status(),
        headers,
        body: null,
        bodyBytes: null,
        bodySha256: null,
        binary: !textTypes.test(contentType),
      };
      trackBodyRead(response.request(), readBody(response, entry));
    };
    target.on('request', onRequest);
    target.on('requestfailed', onRequestFailed);
    target.on('requestfinished', onRequestFinished);
    target.on('response', onResponse);
    return () => {
      target.off('request', onRequest);
      target.off('requestfailed', onRequestFailed);
      target.off('requestfinished', onRequestFinished);
      target.off('response', onResponse);
      forget(recorded);
    };
  };
  // Playwright's page routes do not see a popup's first request, so the guard lives on the context. A page is
  // unrelated only when its opener is known to be unrelated (no opener, or an unrelated page); any other page,
  // including one whose opener is unknown, is guarded.
  const popups = [];
  const pendingPopups = new Set();
  const closePopup = async (popup) => {
    try {
      await popup.close();
    } catch {
      // The popup may already have closed.
    }
  };
  const popupWaiters = [];
  const unrelated = new Set();
  // Drops what an unrelated page contributed: its entries and its requests in flight.
  const forget = (requests) => {
    const dropped = new Set(requests.map((request) => entries.get(request)));
    for (const request of requests) {
      inflight.delete(request);
      bodyReads.delete(request);
      entries.delete(request);
    }
    for (let index = raw.requests.length - 1; index >= 0; index--) {
      if (dropped.has(raw.requests[index])) raw.requests.splice(index, 1);
    }
  };
  // The page is observed from its creation, so its first request is never missed. It counts only when the owned page opened it.
  const onPage = async (popup) => {
    lastActivity = Date.now();
    const discard = observe(popup);
    pendingPopups.add(discard);
    const opener = await popup.opener().catch(() => undefined);
    // Shutdown does not wait for another page's opener. Only a confirmed child is ours to close.
    if (!pendingPopups.delete(discard)) {
      if (opener === owned) await closePopup(popup);
      return;
    }
    if (opener === owned) {
      popups.push(popup);
      for (const wake of popupWaiters.splice(0)) wake();
      return;
    }
    if (opener === null || unrelated.has(opener)) unrelated.add(popup);
    discard();
  };
  const popupsReached = async (count) => {
    while (popups.length < count) {
      await new Promise((wake) => {
        popupWaiters.push(wake);
      });
    }
  };
  // Resolves from the notifier that onPage signals. The deadline only fails the step when no popup opens in time.
  const waitForPopups = async (count, ms) => {
    let timer;
    const expired = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`no ${count} popup opened within ${ms} ms`)), ms);
    });
    try {
      await Promise.race([popupsReached(count), expired]);
    } finally {
      clearTimeout(timer);
    }
  };
  const pageOf = (route) => {
    try {
      return route.request().frame().page();
    } catch {
      return null;
    }
  };
  // The owned page's own route applies the guard to its requests, so the context route leaves them to it.
  // A context route covers a popup's first request only when this Playwright client resumes the popup; a shared browser
  // is covered by the suite's browser-session write net.
  const guardPopups = async (route) => {
    const page = pageOf(route);
    if (page === owned || unrelated.has(page)) return answerRoute(route, route.fallback());
    return answerRoute(route, guard(route));
  };
  const onContextClose = () => {
    contextClosed = true;
  };
  const loadingProbe = () => {
    const visible = (element) =>
      element.getClientRects().length &&
      getComputedStyle(element).display !== 'none' &&
      getComputedStyle(element).visibility !== 'hidden';
    // A determinate wizard progress indicator describes position, not page loading.
    // Explicitly busy or indeterminate progress still blocks readiness.
    if (
      [...document.querySelectorAll('[role="progressbar"]')].some((element) => {
        if (!visible(element) || element.getAttribute('aria-busy') === 'false') return false;
        const value = element.getAttribute('aria-valuenow');
        return (
          element.getAttribute('aria-busy') === 'true' ||
          value == null ||
          value.trim() === '' ||
          !Number.isFinite(Number(value))
        );
      })
    )
      return true;
    const selectors = [
      '.form-loading',
      '.loader',
      '.dataTables_processing',
      ".overlay:not([style*='display: none'])",
      '.modal.in .loading',
      '.modal.show .loading',
    ];
    return selectors.some((selector) => {
      try {
        return [...document.querySelectorAll(selector)].some(visible);
      } catch {
        return false;
      }
    });
  };
  const settle = async (opts = {}) => {
    const quietMs = opts.quietMs ?? settleDefaults.quietMs ?? 1000;
    const timeout = opts.timeout ?? settleDefaults.timeout ?? 20000;
    const settleMs = opts.settleMs ?? settleDefaults.settleMs ?? 0;
    const started = Date.now();
    let settled = false,
      loading = false;
    while (Date.now() - started < timeout) {
      loading = await owned.evaluate(loadingProbe).catch(() => false);
      if (!loading && inflight.size === 0 && bodyReads.size === 0 && Date.now() - lastActivity >= quietMs) {
        settled = true;
        break;
      }
      await sleep(150);
    }
    if (settleMs) await sleep(Math.min(settleMs, 10000));
    if (summary.settlements == null) summary.settlements = [];
    summary.settlements.push({ settled, timeoutMs: timeout, loading, inflight: inflight.size });
    if (!settled) summary.problems.push('page did not settle within ' + timeout + ' ms');
    return settled;
  };
  const observeStep = async (step, index, perform) => {
    const action =
      ['goto', 'fill', 'type', 'select', 'check', 'click', 'press', 'upload', 'clear', 'wait', 'frame'].find((key) =>
        Object.hasOwn(step, key),
      ) ?? 'unsupported';
    const outcome = { index, action, optional: Boolean(step.optional), status: 'started' };
    summary.stepOutcomes.push(outcome);
    let probing = false;
    try {
      const target = step.fill ?? step.type ?? step.select ?? step.check ?? step.click ?? step.press ?? step.clear;
      if (step.optional && target !== undefined) {
        probing = true;
        const locator = owned.locator(resolve(target)).first();
        const matched = await locator.count();
        const visible = matched > 0 && (await locator.isVisible());
        outcome.presence = { matched, visible };
        probing = false;
        if (!visible) {
          outcome.status = 'skipped';
          outcome.reason = matched ? 'optional-target-hidden' : 'optional-target-absent';
          return;
        }
      }
      await perform();
      outcome.status = 'performed';
    } catch (error) {
      outcome.status = 'error';
      outcome.reason = probing ? 'optional-probe-error' : 'action-error';
      throw error;
    }
  };
  /* NOSONAR: single-pass routine, splitting it would change shared state */ const runStep = async (step) => {
    const timeout = step.timeout ?? 20000;
    const q = (selector, scope = owned) => scope.locator(resolve(selector)).first();
    if (step.goto !== undefined) {
      const target = new URL(resolve(step.goto), origin);
      if (target.origin !== origin) throw new Error('Step navigates outside the portal origin');
      refusedNavigation = null;
      // Commit the document, then let the quiet-network settle decide: a browser bridge can hold the
      // window load event open on third-party telemetry long after the portal page is complete.
      await owned.goto(target.href, { waitUntil: 'domcontentloaded', timeout: Math.max(timeout, 45000) });
      await owned.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
    } else if (step.fill !== undefined) await q(step.fill).fill(resolve(step.value ?? ''), { timeout });
    else if (step.type !== undefined) await q(step.type).pressSequentially(resolve(step.value ?? ''), { timeout });
    else if (step.select !== undefined)
      await q(step.select).selectOption(
        step.label !== undefined ? { label: resolve(step.label) } : resolve(step.value ?? ''),
        { timeout },
      );
    else if (step.check !== undefined) await q(step.check).setChecked(step.value !== false, { timeout });
    else if (step.click !== undefined) {
      // `dispatch` fires the DOM click without the hit-target check (a submit input the site CSS collapses to a few pixels).
      if (step.dispatch) await q(step.click).dispatchEvent('click', {}, { timeout });
      else await q(step.click).click({ timeout });
    } else if (step.press !== undefined) await q(step.press).press(step.key ?? 'Enter', { timeout });
    else if (step.upload !== undefined) {
      // Files are inline payloads ({ name, mimeType, base64 }) or paths; with `accept` on the input only matching payloads
      // are sent, one unless the input takes several.
      const input = q(step.upload);
      // One wait for the input, under the step's own timeout: the reads below then find it at once.
      await input.waitFor({ state: 'attached', timeout });
      const accept = ((await input.getAttribute('accept', { timeout }).catch(() => '')) || '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      const multiple = await input.evaluate((el) => Boolean(el.multiple), undefined, { timeout }).catch(() => false);
      const matches = (file) =>
        !accept.length ||
        accept.some((rule) => {
          if (rule.startsWith('.')) return file.name.toLowerCase().endsWith(rule.toLowerCase());
          if (rule.endsWith('/*')) return file.mimeType.startsWith(rule.slice(0, -1));
          return rule === file.mimeType;
        });
      const files = (step.files || [])
        .map((file) =>
          typeof file === 'string'
            ? file
            : { name: file.name, mimeType: file.mimeType, buffer: Buffer.from(file.base64, 'base64') },
        )
        .filter((file) => typeof file === 'string' || matches(file));
      await input.setInputFiles(multiple ? files : files.slice(0, 1), { timeout });
    } else if (step.clear !== undefined) await q(step.clear).fill('', { timeout });
    else if (step.wait !== undefined) {
      if (typeof step.wait === 'number') await sleep(Math.min(step.wait, 15000));
      else if (step.wait.selector)
        await q(step.wait.selector).waitFor({ state: step.wait.state ?? 'visible', timeout });
      else if (step.wait.url)
        await owned.waitForURL((url) => new RegExp(step.wait.url).test(url.pathname + url.search), { timeout });
      else if (step.wait.navigation) await owned.waitForLoadState('load', { timeout });
      else if (step.wait.popup !== undefined) await waitForPopups(step.wait.popup, timeout);
    } else if (step.frame !== undefined) {
      const frame = owned.frameLocator(resolve(step.frame));
      for (const inner of step.steps ?? []) {
        if (inner.fill !== undefined) await q(inner.fill, frame).fill(resolve(inner.value ?? ''), { timeout });
        else if (inner.click !== undefined) await q(inner.click, frame).click({ timeout });
        else if (inner.select !== undefined)
          await q(inner.select, frame).selectOption(
            inner.label !== undefined ? { label: resolve(inner.label) } : resolve(inner.value ?? ''),
            { timeout },
          );
        else if (inner.check !== undefined) await q(inner.check, frame).setChecked(inner.value !== false, { timeout });
        else if (inner.wait?.selector)
          await q(inner.wait.selector, frame).waitFor({ state: inner.wait.state ?? 'visible', timeout });
        else throw new Error('Unsupported frame step: ' + Object.keys(inner).join(','));
      }
    } else throw new Error('Unsupported step: ' + Object.keys(step).join(','));
    if (step.settle !== false) await settle(step.settleOptions ?? {});
  };
  /* NOSONAR: single-pass routine, splitting it would change shared state */ const elementInventory = () => {
    const selectorOf = (element) => {
      const parts = [];
      for (let node = element; node?.nodeType === 1 && node !== document.documentElement; node = node.parentElement) {
        let part = node.tagName.toLowerCase();
        if (node.id) part += '#' + CSS.escape(node.id);
        else {
          const siblings = [...(node.parentElement?.children || [])].filter((item) => item.tagName === node.tagName);
          if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
        }
        parts.unshift(part);
        if (node.id) break;
      }
      return parts.join('>');
    };
    const secret = /__RequestVerificationToken|__VIEWSTATE|__EVENTVALIDATION/;
    const out = [];
    for (const element of document.body ? document.body.querySelectorAll('*') : []) {
      if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(element.tagName)) continue;
      const style = getComputedStyle(element);
      const attributes = {};
      for (const attribute of element.attributes) {
        if (attribute.name === 'nonce') continue;
        attributes[attribute.name] =
          secret.test(element.getAttribute('name') || '') && attribute.name === 'value' ? '{token}' : attribute.value;
      }
      const formControl = ['INPUT', 'SELECT', 'TEXTAREA'].includes(element.tagName) && element.type !== 'password';
      const formControlValue = () => {
        if (element.type === 'checkbox' || element.type === 'radio') return element.checked;
        if (secret.test(element.name)) return '{token}';
        return String(element.value ?? '');
      };
      out.push({
        selector: selectorOf(element),
        tag: element.tagName.toLowerCase(),
        classes: [...element.classList],
        attributes,
        visible: Boolean(element.getClientRects().length) && style.display !== 'none' && style.visibility !== 'hidden',
        disabled: Boolean(element.disabled) || element.getAttribute('aria-disabled') === 'true',
        readonly: Boolean(element.readOnly) || element.getAttribute('aria-readonly') === 'true',
        required: Boolean(element.required) || element.getAttribute('aria-required') === 'true',
        ...(formControl
          ? {
              value: formControlValue(),
            }
          : {}),
      });
      if (out.length >= 20000) break;
    }
    return out;
  };
  const owned = await context.newPage();
  let routing = false;
  try {
    await owned.setViewportSize({ width: 1440, height: 1000 });
    lastActivity = Date.now();
    routing = true;
    context.on('page', onPage);
    context.on('close', onContextClose);
    await context.route('**/*', guardPopups);
    await owned.route('**/*', guard);
    observe(owned);
    owned.on('console', (message) => {
      const location = message.location();
      raw.console.push({
        type: message.type(),
        text: String(message.text()).slice(0, 2000),
        url: location?.url ?? null,
        line: location?.lineNumber ?? null,
      });
    });
    owned.on('pageerror', (error) => raw.pageErrors.push(String(error?.message || error).slice(0, 2000)));
    owned.on('dialog', async (dialog) => {
      raw.dialogs.push({ type: dialog.type(), message: String(dialog.message()).slice(0, 500) });
      await dialog.accept().catch(() => {});
    });
    const started = Date.now();
    let urlBeforeHarness = null;
    let refusedBeforeHarness = null;
    summary.timeline = [];
    summary.stepOutcomes = [];
    const mark = (name) => summary.timeline.push({ at: Date.now() - started, name });
    try {
      // A `harness: true` step (clearing the portal cache between a save and a reload) is not portal behaviour: what it
      // records (requests, console entries, page errors, dialogs) is dropped once it has run, and a scenario that ends on one
      // is judged at the URL before it. Its errors still fail the scenario.
      for (const step of scenario.steps ?? []) {
        const before = step.harness
          ? {
              requests: raw.requests.length,
              console: raw.console.length,
              pageErrors: raw.pageErrors.length,
              dialogs: raw.dialogs.length,
              seq,
              url: owned.url(),
              refusedNavigation,
            }
          : null;
        await observeStep(step, summary.steps + 1, () => runStep(step));
        summary.steps++;
        mark('step ' + summary.steps + ' ' + Object.keys(step)[0] + (step.harness ? ' (harness)' : ''));
        if (before) {
          for (const key of ['requests', 'console', 'pageErrors', 'dialogs']) raw[key].splice(before[key]);
          for (const [request, entry] of entries) if (entry.seq > before.seq) entries.delete(request);
          seq = before.seq;
          urlBeforeHarness = before.url;
          refusedBeforeHarness = before.refusedNavigation;
        } else urlBeforeHarness = null;
      }
      await settle();
      mark('settled');
      const url = new URL(urlBeforeHarness && urlBeforeHarness !== 'about:blank' ? urlBeforeHarness : owned.url());
      const expect = scenario.expect || {};
      // A form that redirects off the site ends the scenario on another origin: with `expect.leavesOrigin` the hostname is
      // the evidence and the foreign page is not inventoried.
      if (url.origin !== origin) {
        if (expect.leavesOrigin) summary.leftOrigin = url.hostname;
        else summary.problems.push('page left the portal origin (' + url.hostname + ')');
      } else if (expect.leavesOrigin) summary.problems.push('page stayed on the portal origin');
      const refused = urlBeforeHarness ? refusedBeforeHarness : refusedNavigation;
      if (refused) summary.problems.push('page submission refused: ' + refused);
      for (const marker of signInMarkers)
        if (
          await owned
            .locator(marker)
            .count()
            .catch(() => 0)
        )
          summary.problems.push('sign-in marker present: ' + marker);
      for (const selector of expect.present || [])
        if (
          !(await owned
            .locator(selector)
            .count()
            .catch(() => 0))
        )
          summary.problems.push('expected element missing: ' + selector);
      for (const selector of expect.absent || [])
        if (
          await owned
            .locator(selector)
            .count()
            .catch(() => 0)
        )
          summary.problems.push('unexpected element present: ' + selector);
      for (const text of expect.text || [])
        if (!(await owned.evaluate(() => document.body?.innerText ?? '').catch(() => '')).includes(text))
          summary.problems.push('expected text missing: ' + JSON.stringify(text));
      if (expect.urlPattern && !new RegExp(expect.urlPattern).test(url.pathname + url.search))
        summary.problems.push('url does not match expectation');
    } catch (error) {
      summary.status = 'error';
      summary.problems.push(String(error?.message || error).slice(0, 1200));
    }
    if (summary.problems.length && summary.status === 'captured') summary.status = 'failed';
    mark('checked');
    raw.dom = summary.leftOrigin ? '' : await owned.evaluate(() => document.documentElement.outerHTML).catch(() => '');
    raw.elements = summary.leftOrigin ? [] : await owned.evaluate(elementInventory).catch(() => []);
    // Same-origin frames (modal forms, lookup create dialogs) are inventoried too: their DOM keyed by the frame path
    // (a repeated path gets #2, #3 …) and their elements with the selector prefixed by "frame(<path>) ".
    raw.frames = [];
    if (!summary.leftOrigin) {
      const seen = {};
      for (const frame of owned.frames()) {
        if (frame === owned.mainFrame()) continue;
        let frameUrl;
        try {
          frameUrl = new URL(frame.url());
        } catch {
          continue;
        }
        if (frameUrl.origin !== origin) continue;
        seen[frameUrl.pathname] = (seen[frameUrl.pathname] ?? 0) + 1;
        const key = frameUrl.pathname + (seen[frameUrl.pathname] > 1 ? '#' + seen[frameUrl.pathname] : '');
        const dom = await frame.evaluate(() => document.documentElement.outerHTML).catch(() => null);
        if (dom === null) continue;
        raw.frames.push({ path: key, dom });
        for (const element of await frame.evaluate(elementInventory).catch(() => []))
          raw.elements.push({ ...element, selector: 'frame(' + key + ') ' + element.selector });
      }
    }
    mark('inventoried');
    raw.title = await owned.title().catch(() => '');
    raw.finalUrl = urlBeforeHarness && urlBeforeHarness !== 'about:blank' ? urlBeforeHarness : owned.url();
    // Only reads of finished requests are awaited here: they end without network. A read of a request still in flight ends
    // with its page.
    await Promise.allSettled([...bodyReads].filter(([request]) => !inflight.has(request)).map(([, read]) => read));
    try {
      // Only the guard bounds the screenshot, so a slow host gets the full budget before the capture is marked failed.
      let guard;
      const shot = owned.screenshot({ fullPage: true, timeout: 0 });
      const expired = new Promise((_resolve, reject) => {
        guard = setTimeout(
          () => reject(new Error(`screenshot guard expired after ${screenshotGuardMs} ms without a screenshot`)),
          screenshotGuardMs,
        );
      });
      try {
        raw.screenshot = (await Promise.race([shot, expired])).toString('base64');
      } finally {
        clearTimeout(guard);
      }
    } catch (error) {
      summary.problems.push('screenshot: ' + String(error && error.message).slice(0, 200)); // NOSONAR: optional chaining would change the false/null result
    }
    mark('screenshot');
  } finally {
    if (routing) {
      context.off('page', onPage);
      context.off('close', onContextClose);
      for (const discard of pendingPopups) discard();
      pendingPopups.clear();
      await context.unroute('**/*', guardPopups).catch(() => {});
      for (const popup of popups) await closePopup(popup);
      await owned.unroute('**/*', guard).catch(() => {});
    }
    const closed = await owned.close().then(
      () => true,
      () => false,
    );
    // Closing the page rejects the reads it still holds, so they end here. A page that did not close may leave them pending,
    // and the capture then returns without them: their evidence keeps body null.
    if (closed) await Promise.allSettled(bodyReads.values());
  }
  summary.finishedAt = new Date().toISOString();
  return { summary, raw };
}

/** Source of the runner for a sandbox that cannot import modules. */
export const pageRunnerSource = () => pageRunner.toString();

/** The files of a scenario folder. */
export const CAPTURE_FILES = [
  'requests.json',
  'dom.html',
  'elements.json',
  'frames.json',
  'console.json',
  'screenshot.png',
  'meta.json',
];

/** Redact raw evidence and write the scenario folder. Returns the capture meta. */
export async function writeCapture(
  { summary, raw },
  { outDir, outputRoot = outDir, origin, side, meta = {}, scenarioId = null },
) {
  ({ summary, raw } = redactCaptureQueryValues(
    redactCaptureControlEvidence({ summary, raw: redactCredentialEvidence(raw) }),
  ));
  // Evidence of another scenario (a late post of an abandoned bridge run) never lands in this folder.
  if (scenarioId && summary?.id !== scenarioId)
    throw new Error(`Capture of ${summary?.id ?? '(unknown)'} refused for scenario ${scenarioId}`);
  await ensureCaptureDestination(outDir, outputRoot, { files: CAPTURE_FILES });
  const origins = [origin];
  // Mirage's own instrumentation (/__sim/ event stream, readiness probes) is not portal traffic and is not evidence.
  const bodyHashOf = (response) => {
    if (response.bodyHashInput) return sha(Buffer.from(response.bodyHashInput, 'base64'));
    if (response.body) return sha(redactTokens(response.body));
    return null;
  };
  const requests = raw.requests
    .filter((entry) => !/\/__sim\//.test(entry.url ?? ''))
    .map((entry) => {
      const response = entry.response
        ? {
            status: entry.response.status,
            ...(entry.response.failure ? { failure: entry.response.failure } : {}),
            headers: redactHeaders(entry.response.headers, origin),
            body:
              entry.response.body === null || entry.response.body === undefined
                ? null
                : redactTokens(entry.response.body),
            bodyBytes: entry.response.bodyBytes ?? null,
            bodySha256: bodyHashOf(entry.response),
            ...(entry.response.bodyHashProvenance ? { bodyHashProvenance: entry.response.bodyHashProvenance } : {}),
          }
        : null;
      return {
        seq: entry.seq,
        method: entry.method,
        url: redactUrl(entry.url, { origins, keepPaging: true }),
        path: (() => {
          try {
            return new URL(entry.url).pathname;
          } catch {
            return entry.url;
          }
        })(),
        resourceType: entry.resourceType,
        headers: redactHeaders(entry.headers, origin),
        body: entry.body === null || entry.body === undefined ? null : redactTokens(entry.body),
        response,
      };
    });
  const consoleEntries = raw.console.map((entry) => ({
    type: entry.type,
    text: normalizeText(redactTokens(entry.text), { origins }).slice(0, 2000),
    ...(entry.url ? { url: redactUrl(entry.url, { origins }), line: entry.line } : {}),
  }));
  const pageErrors = raw.pageErrors.map((text) => normalizeText(text, { origins }).slice(0, 2000));
  await fs.writeFile(path.join(outDir, 'requests.json'), JSON.stringify(requests, null, 2));
  await fs.writeFile(path.join(outDir, 'dom.html'), redactTokens(redactDomCredentials(raw.dom ?? '')));
  await fs.writeFile(path.join(outDir, 'elements.json'), JSON.stringify(raw.elements ?? [], null, 2));
  // Same-origin frame documents (pageRunner): path → DOM, written only when the page has any.
  if (raw.frames?.length)
    await fs.writeFile(
      path.join(outDir, 'frames.json'),
      JSON.stringify(
        Object.fromEntries(raw.frames.map((frame) => [frame.path, redactTokens(redactDomCredentials(frame.dom))])),
        null,
        2,
      ),
    );
  await fs.writeFile(
    path.join(outDir, 'console.json'),
    JSON.stringify({ console: consoleEntries, pageErrors, dialogs: raw.dialogs ?? [] }, null, 2),
  );
  if (raw.screenshot) await fs.writeFile(path.join(outDir, 'screenshot.png'), Buffer.from(raw.screenshot, 'base64'));
  const capture = {
    version: 1,
    scenario: summary.id,
    side,
    ...meta,
    capturedAt: summary.finishedAt ?? new Date().toISOString(),
    startedAt: summary.startedAt,
    timeline: summary.timeline ?? [],
    stepOutcomes: summary.stepOutcomes ?? [],
    status: summary.status,
    problems: summary.problems,
    title: normalizeText(raw.title ?? ''),
    finalUrl: redactUrl(raw.finalUrl ?? '', { origins, keepPaging: true }),
    ...(summary.leftOrigin ? { leftOrigin: summary.leftOrigin } : {}),
    requests: requests.length,
    elements: (raw.elements ?? []).length,
    ...(raw.frames?.length ? { frames: raw.frames.map((frame) => frame.path) } : {}),
    blockedWrites: raw.blockedWrites ?? [],
    identityTraffic: raw.identityTraffic ?? [],
  };
  await fs.writeFile(path.join(outDir, 'meta.json'), JSON.stringify(capture, null, 2));
  return capture;
}

// The scenario's own budget in seconds (the live side's per-scenario default), also the screenshot guard's default.
const SCENARIO_TIMEOUT_DEFAULT_SECONDS = 240;

// The identity hosts of the runner guard's identity traffic: the same literal as the runner's identityHosts.
const CAPTURE_IDENTITY_HOSTS = /(?:^|\.)login\.microsoftonline\.com$|(?:^|\.)login\.live\.com$|(?:^|\.)b2clogin\.com$/i;
const NET_CONTINUE = Object.freeze({ action: 'continue' });
const NET_BLOCK = Object.freeze({ action: 'block' });
const hostOfValue = (value) => URL.parse(value)?.hostname ?? '';
// Header names are matched without regard to case, since a browser may send them in any case.
const headerValue = (headers, name) => {
  const key = Object.keys(headers ?? {}).find((item) => item.toLowerCase() === name);
  return key === undefined ? '' : String(headers[key]);
};
// Identity navigations, as the runner guard has them: a document to a sign-in path, or a document whose referer or origin
// is an identity host.
const isCaptureIdentityNavigation = (request, url) => {
  if (request.resourceType !== 'Document') return false;
  if (/^\/signin-[^/]+$/i.test(url.pathname) || /^\/Account\/Login\/ExternalLogin$/i.test(url.pathname)) return true;
  return ['referer', 'origin'].some((name) =>
    CAPTURE_IDENTITY_HOSTS.test(hostOfValue(headerValue(request.headers, name))),
  );
};
/**
 * The browser-session net's decision for a live capture, with the runner guard's rules. It is at module scope because
 * pageRunner is serialised and cannot share it. A request is continued when it is a read, a sign-in navigation or a
 * request to another origin; a write to the captured origin is continued only when the run allows it, and blocked otherwise.
 */
export function captureNetDecision({
  origin,
  allowWrites = false,
  allowPaths = [],
  allowEntitySets = [],
  readPosts = ['^/_services/entity-(?:grid|subgrid)-data.json(?:/|$)', '^/_services/entity-notes/[^/]+$'],
}) {
  const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\])$/.test(new URL(origin).hostname);
  // A local runtime's own instrumentation endpoints and the portal's list/grid data (POST, reads only) are not writes.
  const isRead = (pathname) =>
    (loopback && pathname.startsWith('/__sim/')) || readPosts.some((pattern) => new RegExp(pattern).test(pathname));
  const isEntitySetWrite = (pathname) => {
    const api = /^\/_api\/([^/(]+)/.exec(pathname);
    return Boolean(api && allowEntitySets.includes(api[1]));
  };
  // A write is allowed only in a run with writes, by a listed path or a listed entity set.
  const writeAllowed = (pathname) =>
    isRead(pathname) ||
    (allowWrites && (allowPaths.some((pattern) => new RegExp(pattern).test(pathname)) || isEntitySetWrite(pathname)));
  return (request) => {
    const method = String(request.method).toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return NET_CONTINUE;
    const url = new URL(request.url);
    if (url.origin !== origin || isCaptureIdentityNavigation(request, url)) return NET_CONTINUE;
    return writeAllowed(url.pathname) ? NET_CONTINUE : NET_BLOCK;
  };
}

/** Runner options shared by every side, from the matrix and the run. */
export function runnerOptions({ scenario, origin, ids, matrix, allowWrites }) {
  return {
    origin,
    scenario: { id: scenario.id, steps: scenario.steps, expect: scenario.expect ?? {} },
    ids,
    allowWrites: Boolean(allowWrites),
    screenshotGuardMs: (scenario.timeout ?? SCENARIO_TIMEOUT_DEFAULT_SECONDS) * 1000,
    ...(matrix.readPosts ? { readPosts: matrix.readPosts } : {}),
    allowPaths: matrix.writeScope?.paths ?? [],
    allowEntitySets: matrix.writeScope?.entitySets ?? [],
    // A scenario that expects the sign-in page (`expect.signIn`: anonymous access to a restrict-read page) checks its own markers.
    signInMarkers: scenario.expect?.signIn ? [] : [...SIGN_IN_MARKERS],
    settle: matrix.settle ?? {},
  };
}

/** In-process capture (local Mirage): run the runner on `page`'s context and write the folder. */
export async function captureScenario(
  page,
  scenario,
  { origin, outDir, outputRoot = outDir, ids = {}, side, meta = {}, matrix = {}, allowWrites = true },
) {
  await ensureCaptureDestination(outDir, outputRoot, { create: false });
  const result = await pageRunner(page, runnerOptions({ scenario, origin, ids, matrix, allowWrites }));
  return writeCapture(result, { outDir, outputRoot, origin, side, meta, scenarioId: scenario.id });
}
