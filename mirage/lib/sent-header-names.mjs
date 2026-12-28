// The header names of an HTTP answer as its server spelled them. A flow's Http action keeps that spelling (recorded
// 2026-12-22), but fetch() gives every name in lower case. The HTTP client behind fetch() reports the header lines of each
// answer on a diagnostics channel of Node.js; a call is matched to its request by its asynchronous context.
import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';

const calls = new AsyncLocalStorage(),
  callOf = new WeakMap(), // client request -> the call that sent it
  sentNames = new WeakMap(); // Response -> Map of lower-case name -> name as sent

subscribe('undici:request:create', ({ request }) => {
  const call = calls.getStore();
  if (call) callOf.set(request, call);
});
subscribe('undici:request:headers', ({ request, response }) => {
  const call = callOf.get(request);
  if (call) call.rawHeaders = response.headers;
});

/** Keeps the names of `rawHeaders` (name, value, name, value...) for an answer; of two spellings of one name the first. */
export function rememberHeaderNames(response, rawHeaders) {
  const names = new Map();
  for (let index = 0; index < (rawHeaders?.length ?? 0); index += 2) {
    const name = String(rawHeaders[index]);
    if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  sentNames.set(response, names);
  return response;
}

/** fetch() whose answer sentHeaders() can read. */
export async function fetchWithHeaderNames(url, init) {
  const call = { rawHeaders: null };
  return rememberHeaderNames(await calls.run(call, () => fetch(url, init)), call.rawHeaders);
}

/** The headers of an answer as an object, with the names as sent; a name that is not known stays in lower case. */
export function sentHeaders(response) {
  const names = sentNames.get(response);
  return Object.fromEntries(Array.from(response.headers, ([name, value]) => [names?.get(name) ?? name, value]));
}
