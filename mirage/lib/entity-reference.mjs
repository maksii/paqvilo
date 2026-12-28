// The key and reference forms of OData addresses. A module of its own: also those that data.mjs imports need them.
import { DataError } from './data-error.mjs';
import { parseNumericLiteral } from './exact-numeric.mjs';

/**
 * Parse an entity reference used by @odata.bind/@odata.id: absolute portal
 * URLs, /_api/set(key), /set(key) or set(key). The caller checks origins.
 */
export function parseEntityReference(value) {
  let text = String(value ?? '').trim();
  let origin = null;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) {
    let url;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    if (url.search || url.hash || url.username || url.password) return null;
    origin = url.origin;
    try {
      text = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
  }
  text = text.replace(/^\/?_api\//, '').replace(/^\//, '');
  const match = /^([A-Za-z_]\w*)\((.+)\)$/s.exec(text);
  if (!match) return null;
  const key = match[2].trim();
  if (!validEntityReferenceKey(key)) return null;
  return {
    set: match[1],
    id: /=/.test(key) ? key : key.replace(/^'(.*)'$/, '$1').replace(/^\{(.*)\}$/, '$1'),
    origin,
  };
}
const QUOTED_KEY_LITERAL = /'(?:[^']|'')*'/g;
// Parentheses belong to a quoted literal only. An alternate-key list must parse as one.
function validEntityReferenceKey(key) {
  if (/[()]/.test(key.replace(QUOTED_KEY_LITERAL, ''))) return false;
  if (!key.includes('=')) return true;
  try {
    parseKeySegment(key);
    return true;
  } catch {
    return false;
  }
}

/**
 * Alternate key segment `a='x',b=2` as a column map; null for a primary key. `stats`, when a caller passes one, gets
 * `positions`: the number of characters the scanning loops step over (tests use it to bound the work).
 */
export function parseKeySegment(key, stats) {
  const text = String(key ?? '').trim();
  if (!text.includes('=')) return null;
  // The request names the columns: collect them in a Map, never as properties written to an object.
  const parts = new Map(),
    state = { index: 0, stats };
  while (state.index < text.length) parseKeyPart(text, state, parts);
  return Object.fromEntries(parts);
}

function countKeyScan(state, from) {
  if (state.stats) state.stats.positions += state.index - from;
}

/* NOSONAR */ function parseKeyPart(text, state, parts) {
  skipKeyWhitespace(text, state);
  const nameStart = state.index;
  if (!/[A-Za-z_]/.test(text[state.index] ?? '')) invalidKeySegment();
  state.index++;
  while (state.index < text.length && /\w/.test(text[state.index])) state.index++;
  countKeyScan(state, nameStart);
  const name = text.slice(nameStart, state.index).toLowerCase();
  if (['__proto__', 'prototype', 'constructor'].includes(name) || parts.has(name)) invalidKeySegment();
  skipKeyWhitespace(text, state);
  if (text[state.index++] !== '=') invalidKeySegment();
  skipKeyWhitespace(text, state);
  const valueStart = state.index;
  if (text[state.index] === "'") parseQuotedKeyValue(text, state);
  else {
    while (state.index < text.length && text[state.index] !== ',') state.index++;
    countKeyScan(state, valueStart);
  }
  const raw = text.slice(valueStart, state.index).trim();
  if (!raw) invalidKeySegment();
  skipKeyWhitespace(text, state);
  if (state.index < text.length && text[state.index++] !== ',') invalidKeySegment();
  if (raw.startsWith("'")) parts.set(name, raw.slice(1, -1).replaceAll("''", "'"));
  else if (/^-?\d+(?:\.\d+)?$/.test(raw)) parts.set(name, parseNumericLiteral(raw));
  else parts.set(name, raw.replace(/^\{(.*)\}$/, '$1'));
}

function parseQuotedKeyValue(text, state) {
  const from = state.index++;
  let closed = false;
  while (state.index < text.length) {
    if (text[state.index++] !== "'") continue;
    if (text[state.index] === "'") {
      state.index++;
      continue;
    }
    closed = true;
    break;
  }
  countKeyScan(state, from);
  if (!closed) invalidKeySegment();
}

function skipKeyWhitespace(text, state) {
  const from = state.index;
  while (state.index < text.length && /\s/.test(text[state.index])) state.index++;
  countKeyScan(state, from);
}

function invalidKeySegment() {
  throw new DataError('Invalid alternate key segment', 400, 'InvalidKey');
}

/** The answer to a request whose named key finds no row: it names the key, or the row when the key is its id. */
export function missingKeyError(mapping, alternate) {
  const named = alternate[mapping.idColumn];
  if (named !== undefined && Object.keys(alternate).length === 1) {
    const id = String(named).toLowerCase();
    return new DataError(`${mapping.logicalName} With Id = ${id} Does Not Exist`, 404, 'NotFound', {
      id,
      innerCode: '0x80040217',
    });
  }
  return new DataError(
    `A record with the specified key values does not exist in ${mapping.logicalName} entity`,
    404,
    'NotFound',
    { innerCode: '0x80060891' },
  );
}
