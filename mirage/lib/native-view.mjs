// Native views preserve the exported query when substituting context or advancing lookup pages.
// Grid and feed queries edit the tree before serializing the FetchXML sent to the read provider.
import { DataError } from './data-error.mjs';
import { xmlAttributes, xmlStartTag, xmlTokens } from './xml-text.mjs';

export const xmlEscape = (value, apostrophe = '&apos;') =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": apostrophe })[c],
  );
const xmlDecode = (value) =>
  String(value ?? '').replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity) => {
    if (entity[0] !== '#') return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[entity.toLowerCase()];
    const code = entity[1].toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return String.fromCodePoint(code);
  });

// ---- Minimal FetchXML tree (parse, edit and serialize without guessing by regex).

export function parseFetchTree(source) {
  if (/<!DOCTYPE|<!ENTITY/i.test(source))
    throw new DataError('FetchXML declarations are not supported', 400, 'UnsupportedQuery');
  const root = { name: '#document', attrs: {}, children: [], text: '' };
  const stack = [root];
  for (const token of xmlTokens(source)) {
    parseFetchToken(token, stack);
  }
  if (stack.length !== 1 || root.children.length !== 1)
    throw new DataError('One complete FetchXML root is required', 400, 'UnsupportedQuery');
  return root.children[0];
}

function parseFetchToken(token, stack) {
  if (token.startsWith('<!--') || token.startsWith('<?')) return;
  if (token.startsWith('</')) {
    const name = token.slice(2, -1).trim();
    if (stack.length === 1 || stack.pop().name !== name)
      throw new DataError('Malformed FetchXML closing element', 400, 'UnsupportedQuery');
    return;
  }
  if (!token.startsWith('<')) {
    stack.at(-1).text += xmlDecode(token);
    return;
  }
  const tag = xmlStartTag(token);
  if (!tag) throw new DataError('Malformed FetchXML element', 400, 'UnsupportedQuery');
  const attrs = {};
  for (const [name, value] of xmlAttributes(tag.markup)) attrs[name] = xmlDecode(value);
  const node = { name: tag.name, attrs, children: [], text: '' };
  stack.at(-1).children.push(node);
  if (!tag.selfClosing) stack.push(node);
}

export function serializeFetchTree(node) {
  const attrs = Object.entries(node.attrs)
    .filter(([, value]) => value != null)
    .map(([key, value]) => ` ${key}="${xmlEscape(value)}"`)
    .join('');
  const text = node.text?.trim() ? xmlEscape(node.text.trim()) : '';
  const inner = text + node.children.map(serializeFetchTree).join('');
  return inner ? `<${node.name}${attrs}>${inner}</${node.name}>` : `<${node.name}${attrs}/>`;
}

/**
 * Complete an exported lookup view without silently dropping later pages. `diagnostic` receives the findings about the view
 * `name`.
 */
export async function readLookupView(fetchXml, readProvider, identity, { name, diagnostic } = {}) {
  const root = lookupFetchRoot(fetchXml);
  const { initialPage, baseAttributes } = root;
  const rows = [],
    cookies = new Set();
  const options = diagnostic ? { gridView: { name }, reportUncheckedRead: diagnostic } : undefined;
  let xml = fetchXml;
  for (let page = initialPage; page < initialPage + 100; page++) {
    const result = await readProvider.fetchXml(xml, identity, options);
    rows.push(...(result.entities ?? result.value ?? []));
    if (rows.length > 100000)
      throw Object.assign(new Error('Lookup view exceeds the bounded 100,000-row limit.'), {
        status: 501,
        code: 'LOOKUP_VIEW_LIMIT',
      });
    if (!result.more_records) return rows;
    const cookie = result.paging_cookie;
    if (!cookie || cookies.has(cookie) || !(result.entities ?? result.value)?.length)
      throw Object.assign(new Error('Lookup view pagination did not provide a new usable paging cookie.'), {
        status: 501,
        code: 'LOOKUP_VIEW_PAGING_UNRESOLVED',
      });
    cookies.add(cookie);
    xml =
      fetchXml.slice(0, root.start) +
      `${root.tag}${baseAttributes} page="${page + 1}" paging-cookie="${xmlEscape(cookie, '&#39;')}">` +
      fetchXml.slice(root.end);
  }
  throw Object.assign(new Error('Lookup view exceeds the bounded 100-page limit.'), {
    status: 501,
    code: 'LOOKUP_VIEW_LIMIT',
  });
}

// Walk each attribute once. A global whitespace/backreference expression can
// repeatedly rescan a long missing quote or whitespace run. Quoted values also
// must stay opaque: text such as ` page='2'` inside another value is not paging.
function tagEnd(source, start, stats) {
  let quote = '',
    end = start;
  for (; end < source.length; end++) {
    const char = source[end];
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '>') break;
  }
  if (stats) stats.positions += end - start;
  return end;
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function fetchAttribute(attributes, at) {
  const whitespace = at;
  while (at < attributes.length && /\s/.test(attributes[at])) at++;
  const nameStart = at;
  while (at < attributes.length && /[\w:.-]/.test(attributes[at])) at++;
  if (at === nameStart) return { at: at + 1 };
  const name = attributes.slice(nameStart, at).toLowerCase();
  while (at < attributes.length && /\s/.test(attributes[at])) at++;
  if (attributes[at] !== '=') return { at };
  at++;
  while (at < attributes.length && /\s/.test(attributes[at])) at++;
  const delimiter = attributes[at];
  if (delimiter !== '"' && delimiter !== "'") {
    while (at < attributes.length && !/\s/.test(attributes[at])) at++;
    return { at };
  }
  const valueStart = ++at;
  while (at < attributes.length && attributes[at] !== delimiter) at++;
  if (at === attributes.length) return { at, incomplete: true };
  return { at: at + 1, name, whitespace, value: attributes.slice(valueStart, at) };
}

function lookupFetchRoot(xml) {
  const match = /<fetch\b/i.exec(xml);
  if (!match) throw new Error('Lookup view requires a FetchXML root.');
  const start = match.index,
    attributesStart = start + match[0].length;
  const end = tagEnd(xml, attributesStart);
  if (end === xml.length) throw new Error('Lookup view requires a complete FetchXML root.');
  const attributes = xml.slice(attributesStart, end),
    parts = [];
  let at = 0,
    copied = 0,
    initialPage;
  while (at < attributes.length) {
    const parsed = fetchAttribute(attributes, at);
    at = parsed.at;
    if (parsed.incomplete) break;
    if (parsed.name === 'page' || parsed.name === 'paging-cookie') {
      parts.push(attributes.slice(copied, parsed.whitespace));
      copied = at;
      if (parsed.name === 'page' && initialPage === undefined && /^\d+$/.test(parsed.value))
        initialPage = Number(parsed.value);
    }
  }
  parts.push(attributes.slice(copied));
  return { start, end: end + 1, tag: match[0], initialPage: initialPage ?? 1, baseAttributes: parts.join('') };
}

/**
 * Power Pages view controls substitute context-marked conditions at any depth. `stats`, when a caller passes one, gets
 * `positions`: the characters the tag, attribute and delimiter scans step over (tests use it to bound the work).
 */
export function contextualViewFetchXml(xml, { user, identity, website } = {}, stats = undefined) {
  const contact = user ?? identity;
  const ids = {
    contact: contact?.contactId ?? contact?.id,
    account: contact?.accountId ?? contact?.parentcustomerid?.id ?? contact?.parentcustomerid,
    adx_website: website?.id,
  };
  const parts = [];
  let copied = 0,
    position = 0;
  while (position < xml.length) {
    const start = xml.indexOf('<', position);
    if (stats) stats.positions += (start < 0 ? xml.length : start + 1) - position;
    if (start < 0) break;
    position = start + 1;
    if (xml.slice(start + 1, start + 10).toLowerCase() !== 'condition' || /\w/.test(xml[start + 10] ?? '')) continue;
    const end = tagEnd(xml, start + 10, stats);
    // An unterminated tag/attribute is left as authored; do not rescan each
    // nested '<condition' prefix in its suffix.
    if (end === xml.length) break;
    const tag = xml.slice(start, end + 1);
    const replacement = contextualConditionTag(tag, ids, stats);
    parts.push(xml.slice(copied, start), replacement);
    copied = end + 1;
    position = end + 1;
  }
  parts.push(xml.slice(copied));
  return parts.join('');
}

function contextualConditionTag(tag, ids, stats) {
  const attributes = conditionAttributes(tag, stats);
  const type = attributes.type?.toLowerCase();
  if (!Object.hasOwn(ids, type)) return tag;
  const value = xmlEscape(ids[type] || '00000000-0000-0000-0000-000000000000', '&#39;');
  if (attributes.value)
    return tag.slice(0, attributes.value.start) + `value="${value}"` + tag.slice(attributes.value.end);
  if (attributes.hasValue) return tag;
  let close = tag.length - 1;
  while (close > 0 && /\s/.test(tag[close - 1])) {
    close--;
    if (stats) stats.positions++;
  }
  if (tag[close - 1] === '/') close--;
  return tag.slice(0, close) + ` value="${value}"` + tag.slice(close);
}

// Read only the two contextual attributes, preserving all authored spacing,
// quoting and unknown attributes outside the replaced value span.
function conditionAttributes(tag, stats) {
  const result = { hasValue: false };
  let at = 10;
  while (at < tag.length - 1) {
    const parsed = readConditionAttribute(tag, at);
    if (stats) stats.positions += parsed.at - at;
    at = parsed.at;
    if (parsed.hasValue) result.hasValue = true;
    if (parsed.done) break;
    if (parsed.name === 'uitype') result.type ??= parsed.value;
    if (parsed.name === 'value' && parsed.valueSpan) result.value ??= parsed.valueSpan;
  }
  return result;
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function readConditionAttribute(tag, at) {
  if (!/[\w:.-]/.test(tag[at])) return { at: at + 1 };
  const start = at;
  while (at < tag.length - 1 && /[\w:.-]/.test(tag[at])) at++;
  const name = tag.slice(start, at).toLowerCase();
  while (at < tag.length - 1 && /\s/.test(tag[at])) at++;
  if (tag[at] !== '=') return { at };
  at++;
  while (at < tag.length - 1 && /\s/.test(tag[at])) at++;
  const hasValue = name === 'value';
  const quote = tag[at];
  if (quote !== '"' && quote !== "'") {
    while (at < tag.length - 1 && !/\s/.test(tag[at])) at++;
    return { at, hasValue };
  }
  const valueStart = ++at;
  while (at < tag.length - 1 && tag[at] !== quote) at++;
  if (at === tag.length - 1) return { at, hasValue, done: true };
  const value = tag.slice(valueStart, at);
  const valueSpan = hasValue ? { start, end: at + 1 } : undefined;
  return { at: at + 1, name, hasValue, value, valueSpan };
}
