// Reads portal Web API (/_api) requests out of exported text: the request expressions, their query options and their route.
// Shared by the static inventory (mirage/webapi-inventory.mjs) and the field list rule (lense/analysis/webapi-field-rules.mjs).
import { stripLastLineQuery } from './strip-last-line-query.mjs';

/** Stands for a part of a request that is built at run time. */
export const PLACEHOLDER = '⟦dyn⟧';

function templateExpressionEnd(text, index) {
  let depth = 1,
    cursor = index + 2;
  while (cursor < text.length && depth) {
    if (text[cursor] === '{') depth++;
    else if (text[cursor] === '}') depth--;
    cursor++;
  }
  return cursor;
}

/** Read a JS string literal starting at `start` (a quote character). */
export function readLiteral(text, start, resolve = () => null) {
  const quote = text[start];
  let out = '';
  let index = start + 1;
  while (index < text.length) {
    const c = text[index];
    if (c === '\\') {
      out += text[index + 1] ?? '';
      index += 2;
      continue;
    }
    if (c === quote) return { value: out, end: index + 1 };
    if (quote !== '`' && c === '\n') return { value: out, end: index };
    if (quote === '`' && c === '$' && text[index + 1] === '{') {
      const end = templateExpressionEnd(text, index);
      out += resolve(text.slice(index + 2, end - 1).trim(), index) ?? PLACEHOLDER;
      index = end;
      continue;
    }
    out += c;
    index++;
  }
  return { value: out, end: index };
}

function expressionEnd(text, index) {
  let depth = 0,
    cursor = index;
  while (cursor < text.length) {
    const ch = text[cursor];
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) {
      if (!depth) break;
      depth--;
    } else if (depth === 0 && (ch === '+' || ch === ',' || ch === ';' || ch === '\n')) break;
    cursor++;
  }
  return cursor;
}

/** Extend a literal through `+ expr + 'literal'` concatenations on the same statement. */
export function readConcatenation(text, end, resolve = () => null) {
  let value = '';
  let index = end;
  for (let guard = 0; guard < 50; guard++) {
    const rest = /^\s*\+\s*/.exec(text.slice(index, index + 200));
    if (!rest) break;
    index += rest[0].length;
    const c = text[index];
    if (c === "'" || c === '"' || c === '`') {
      const literal = readLiteral(text, index, resolve);
      value += literal.value;
      index = literal.end;
      continue;
    }
    const next = expressionEnd(text, index);
    value += resolve(text.slice(index, next).trim(), index) ?? PLACEHOLDER;
    index = next;
  }
  return { value, end: index };
}

/** Locate /_api expressions with their literal URL template text. */
function findApiLiteralStart(text, at) {
  for (let i = at - 1; i >= 0 && at - i < 4000; i--) {
    const c = text[i];
    if ((c === "'" || c === '"') && text[i - 1] !== '\\') {
      const lineBreak = text.lastIndexOf('\n', at);
      return i > lineBreak ? i : -1;
    }
    if (c === '`' && text[i - 1] !== '\\') return i;
    if (c === '\n' && !text.slice(Math.max(0, i - 4000), i).includes('`')) break;
  }
  return -1;
}

function replaceDelimited(text, open, close, replacement, standalone = false) {
  const parts = [];
  let cursor = 0;
  let search = 0;
  while (search < text.length) {
    const start = text.indexOf(open, search);
    if (start < 0) break;
    if (standalone && (start === 0 || !/\s/.test(text[start - 1]))) {
      search = start + 1;
      continue;
    }
    let end = text.indexOf(close, start + open.length);
    if (standalone)
      while (end >= 0 && !/[\s/>]/.test(text[end + close.length] ?? '')) end = text.indexOf(close, end + 1);
    if (end < 0) break;
    parts.push(text.slice(cursor, start), replacement);
    cursor = end + close.length;
    search = cursor;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

function normalizeApiUrl(url) {
  return replaceDelimited(replaceDelimited(url, '{{', '}}', PLACEHOLDER), '{%', '%}', '')
    .replace(/\{\d+\}/g, PLACEHOLDER)
    .trim();
}

/**
 * The /_api request texts of a source: `{ index, start, end, url }`, with `index` at `/_api/`, `start` at the literal's
 * quote (-1 for unquoted text) and `end` after the expression. `resolve(expression, position)` may give the text of an
 * expression inside one, such as a constant; without a text (null) it reads as PLACEHOLDER. `anyTable` also gives the
 * requests whose table name is not a literal.
 */
export function extractApiExpressions(text, { resolve = () => null, anyTable = false } = {}) {
  const results = [];
  const pattern = anyTable ? /\/_api\/(?:[A-Za-z_]|\$\{|['"]\s*\+)/g : /\/_api\/[A-Za-z_]/g;
  let match;
  while ((match = pattern.exec(text))) {
    const at = match.index;
    const start = findApiLiteralStart(text, at);
    let url,
      end,
      prefix = '';
    if (start >= 0) {
      const literal = readLiteral(text, start, resolve);
      if (literal.end <= at) continue;
      const fromApi = literal.value.indexOf('/_api/');
      const rest = readConcatenation(text, literal.end, resolve);
      url = literal.value.slice(Math.max(fromApi, 0)) + rest.value;
      prefix = literal.value.slice(0, Math.max(fromApi, 0));
      end = rest.end;
    } else {
      // Unquoted snippet/template URL text keeps OData string quotes, spaces and
      // inline FetchXML; it ends at a line break, double quote or backtick.
      const tail = /^[^"`\r\n]+/.exec(text.slice(at));
      url = tail ? tail[0] : '/_api/';
      end = at + url.length;
    }
    results.push({ index: at, start, end, prefix, url: normalizeApiUrl(url) });
    pattern.lastIndex = at + 6;
  }
  return results;
}

/** Split a query string into raw name/value pairs without breaking FetchXML values. */
export function splitQuery(query) {
  const positions = [];
  const pattern = /(?:^|&)([$@]?[A-Za-z][\w.]*)=/g;
  let match;
  while ((match = pattern.exec(query)))
    positions.push({ name: match[1], start: match.index, valueStart: pattern.lastIndex });
  const params = [];
  positions.forEach((item, index) => {
    if (item.name.toLowerCase() === 'fetchxml') {
      params.push({ name: item.name, value: query.slice(item.valueStart) });
      positions.length = index + 1;
      return;
    }
    const end = positions[index + 1]?.start ?? query.length;
    params.push({ name: item.name, value: query.slice(item.valueStart, end) });
  });
  return params;
}
/** A percent-encoded query value as text; a broken escape stays as written. */
export const decodeQueryValue = (value) => {
  try {
    return /%[\da-f]{2}/i.test(value) ? decodeURIComponent(value) : value;
  } catch {
    return value;
  }
};

/** FetchXML text of a request or a template without its Liquid and script parts. */
export function concreteFetch(text) {
  const tagsRemoved = replaceDelimited(text, '{%', '%}', '');
  const attributesRemoved = replaceDelimited(tagsRemoved, '{{', '}}', '', true);
  const outputsRemoved = replaceDelimited(attributesRemoved, '{{', '}}', PLACEHOLDER);
  const expressionsRemoved = replaceDelimited(outputsRemoved, '${', '}', PLACEHOLDER).replace(/\{\d+\}/g, PLACEHOLDER);
  return replaceDelimited(expressionsRemoved, '<!--', '-->', '');
}

function classifyCollectionShape(segments) {
  if (!segments.length) return 'collection';
  if (segments[0] === '$count') return 'collection/$count';
  return `other:${segments.join('/')}`;
}

function classifyEntityShape(key, segments) {
  if (!segments.length) return /=/.test(key) ? 'entity(alternate-key)' : 'entity';
  if (segments.at(-1) === '$ref')
    return segments.length === 2 && /\(/.test(segments[0]) ? 'entity/navigation(key)/$ref' : 'entity/navigation/$ref';
  if (segments.at(-1) === '$value') return 'entity/property/$value';
  if (segments.length === 1) return 'entity/property-or-navigation';
  return `other:${segments.join('/')}`;
}

function classifyRouteShape(entitySet, key, segments) {
  if (entitySet === 'cloudflow') return 'cloudflow';
  if (!key) return classifyCollectionShape(segments);
  return classifyEntityShape(key, segments);
}

/** The entity set and the kind of route of a /_api path. */
export function routeShape(pathText) {
  const clean = stripLastLineQuery(pathText);
  const match = /^\/_api\/([A-Za-z_]\w*)(\([^)]*\))?((?:\/[^/]+)*)$/.exec(clean);
  if (!match) return { entitySet: null, shape: 'unparsed' };
  const [, entitySet, key, rest] = match;
  const segments = rest.split('/').filter(Boolean);
  return { entitySet, shape: classifyRouteShape(entitySet, key, segments) };
}
