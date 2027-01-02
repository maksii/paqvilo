/**
 * The answer class of a swept request: one name for what the visitor got, from facts of the answer only (status, the
 * runtime's own route header, its diagnostics, the content type and the rendered page content). The text of a page never
 * decides. The rules are documented in mirage/docs/liquid-parity.md#answer-classes.
 */
import { liquidErrorTexts } from './render-sweep-outcomes.mjs';
import { replaceLiquidComments } from './text-scanning.mjs';

const REQUEST_VALUE = String.raw`\b(?:request\s*\.\s*params|params)\s*(?:\.\s*([A-Za-z_][\w-]*)|\[\s*['"]([^'"]+)['"]\s*\])`;
// What a page prints for a lookup by a parameter the request does not have (hosted capture, 2026-12-05).
const NO_KEY = /Value cannot be null\.\s*Parameter name: key\b/;

/** The outputs and tags of a Liquid source. An opening mark that nothing closes is text. */
function* liquidCode(source) {
  const opening = /\{[{%]/g;
  const unclosed = new Set();
  for (let found = opening.exec(source); found; found = opening.exec(source)) {
    const close = found[0] === '{{' ? '}}' : '%}';
    const end = unclosed.has(close) ? -1 : source.indexOf(close, found.index + 2);
    if (end < 0) {
      // Nothing closes a later one either, so the rest is not searched again.
      unclosed.add(close);
      opening.lastIndex = found.index + 1;
    } else {
      opening.lastIndex = end + 2;
      yield source.slice(found.index, end + 2);
    }
  }
}

/** The request parameters that the Liquid of these sources reads by a fixed name, each once and in lower case. */
function requestParameters(sources) {
  const names = new Set();
  for (const source of sources)
    for (const code of liquidCode(replaceLiquidComments(String(source ?? ''), () => '')))
      for (const [, dotted, quoted] of code.matchAll(new RegExp(REQUEST_VALUE, 'g')))
        names.add((dotted ?? quoted).toLowerCase());
  return [...names].sort((left, right) => (left < right ? -1 : 1));
}

/** The parameters that the sources read and the address does not give. */
export function missingParameters(sources, url) {
  const { searchParams } = new URL(url, 'http://local.invalid'); // NOSONAR: reserved placeholder host, not a real transport
  const given = new Set([...searchParams.keys()].map((name) => name.toLowerCase()));
  return requestParameters(sources).filter((name) => !given.has(name));
}

function refusedClass({ status, route }) {
  if (status >= 500) return 'server-error';
  if (status === 401 || status === 403) return 'access-denied';
  if (status === 404 || status === 410) return 'not-found';
  if (status >= 400) return 'http-error';
  return route === 'sign-in' ? 'sign-in' : 'redirect';
}

/** The kind of a body that is whole and shows something. */
function contentClass({ document, contentType, body }) {
  if (document) return 'document';
  if (/^\s*[{[]/.test(body) && /\b(?:html|json)\b/i.test(contentType ?? ''))
    try {
      JSON.parse(body);
      return 'json';
    } catch {
      return 'fragment';
    }
  return /\bjson\b/i.test(contentType ?? '') ? 'json' : 'fragment';
}

/**
 * The class of one result of the sweep. `route` is the answer's `x-sim-route` header, `empty` says that the page rendered
 * no content, and `missing` lists the parameters that the page reads and the request left out.
 */
export function answerClass(result, { body = '', route = null, empty = false, missing = [] } = {}) {
  if (result.failure) return 'request-failed';
  if (result.status < 200 || result.status >= 300) return refusedClass({ status: result.status, route });
  const needsInput = (otherwise) => (missing.length ? 'needs-input' : otherwise);
  const errors = liquidErrorTexts(result);
  if (errors.length) return errors.every((error) => NO_KEY.test(error)) ? needsInput('liquid-error') : 'liquid-error';
  if (result.invalidJson) return needsInput('invalid-json');
  if (empty || !body.trim()) return needsInput('empty');
  return contentClass({ ...result, body });
}
