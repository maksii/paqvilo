// The XML of the workflow functions xml(), json() and xpath(): a namespace-aware reader for one document, the text of a node,
// and the conversions between XML and JSON (attributes as @name, text as #text, a repeated element as an array:
// https://learn.microsoft.com/azure/logic-apps/expression-functions-reference#json). A DTD is refused, so a document cannot
// declare entities. Text of whitespace only between elements is left out (assumed).
import { DataError } from './data-error.mjs';
import { isExactNumeric } from './exact-numeric.mjs';

const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/';
const MAX_DEPTH = 256;
const NAME_START = String.raw`[\p{L}\p{Nl}_:]`;
const NAME_CHAR = String.raw`[\p{L}\p{Nl}\p{Nd}\p{M}_:.\u00b7-]`;
const NAME = new RegExp(NAME_START + NAME_CHAR + '*', 'uy');
const START_CHAR = new RegExp(`^${NAME_START}$`, 'u');
const INNER_CHAR = new RegExp(`^${NAME_CHAR}$`, 'u');
const WHITESPACE = /[ \t\r\n]*/y;
const BLANK = /^[ \t\r\n]*$/;
const DECLARATION = /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"(1\.\d+)"|'(1\.\d+)')([^?]*)\?>/;
const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export const xmlFailure = (message) => new DataError(message, 400, 'LocalFlowExpression');
const invalid = (message) => xmlFailure(`The XML is not valid: ${message}.`);

const isXmlCharacter = (code) =>
  code === 9 ||
  code === 10 ||
  code === 13 ||
  (code >= 0x20 && code <= 0xd7ff) ||
  (code >= 0xe000 && code <= 0xfffd) ||
  (code >= 0x10000 && code <= 0x10ffff);
function characterOf(reference) {
  const hex = reference.startsWith('#x'),
    code = Number.parseInt(reference.slice(hex ? 2 : 1), hex ? 16 : 10);
  if (!isXmlCharacter(code)) throw invalid('a character reference names no XML character');
  return String.fromCodePoint(code);
}
/** The text of XML character data: the five XML entities and the character references are decoded. */
export function decodeXmlText(text) {
  return text.replaceAll(/&([^;&]*;?)/g, (whole, body) => {
    const name = body.slice(0, -1);
    if (!body.endsWith(';')) throw invalid('an & starts no reference');
    if (Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
    if (!/^#(?:x[\dA-Fa-f]+|\d+)$/.test(name)) throw invalid(`the entity '${name}' is not declared`);
    return characterOf(name);
  });
}
const escapeText = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const escapeAttribute = (text) =>
  escapeText(text)
    .replaceAll('"', '&quot;')
    .replaceAll('\t', '&#x9;')
    .replaceAll('\n', '&#xA;')
    .replaceAll('\r', '&#xD;');

/** XmlConvert.EncodeName: every character a name cannot hold as _xHHHH_. */
export function encodeXmlName(name) {
  const escaped = name.replaceAll(/_(?=x[\dA-Fa-f]{4}(?:[\dA-Fa-f]{4})?_)/g, '_x005F_');
  let out = '';
  for (const char of escaped) {
    const code = char.codePointAt(0),
      allowed = (out ? INNER_CHAR : START_CHAR).test(char);
    const width = code > 0xffff ? 8 : 4;
    out += allowed ? char : `_x${code.toString(16).toUpperCase().padStart(width, '0')}_`;
  }
  return out;
}
/** XmlConvert.DecodeName: the characters behind _xHHHH_. */
export const decodeXmlName = (name) =>
  name.replaceAll(/_x([\dA-Fa-f]{8}|[\dA-Fa-f]{4})_/g, (whole, hex) => {
    const code = Number.parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

function splitName(name) {
  const parts = name.split(':');
  if (parts.length > 2 || parts.some((part) => !part)) throw invalid(`'${name}' is not a name`);
  return parts.length === 2 ? { prefix: parts[0], local: parts[1] } : { prefix: '', local: name };
}
function namespaceOf(scope, prefix) {
  if (!scope.has(prefix)) {
    if (!prefix) return '';
    throw invalid(`the prefix '${prefix}' is not declared`);
  }
  return scope.get(prefix);
}

class Reader {
  constructor(text) {
    this.text = text;
    this.at = 0;
    this.order = 0;
    this.depth = 0;
  }
  node(type, parent, rest) {
    return { type, parent, order: this.order++, ...rest };
  }
  space() {
    WHITESPACE.lastIndex = this.at;
    WHITESPACE.exec(this.text);
    const moved = WHITESPACE.lastIndex > this.at;
    this.at = WHITESPACE.lastIndex;
    return moved;
  }
  name() {
    NAME.lastIndex = this.at;
    const match = NAME.exec(this.text);
    if (!match) throw invalid(`a name is expected at position ${this.at}`);
    this.at = NAME.lastIndex;
    return match[0];
  }
  take(text) {
    if (!this.text.startsWith(text, this.at)) throw invalid(`'${text}' is expected at position ${this.at}`);
    this.at += text.length;
  }
  until(end) {
    const stop = this.text.indexOf(end, this.at);
    if (stop < 0) throw invalid(`'${end}' is missing`);
    const value = this.text.slice(this.at, stop);
    this.at = stop + end.length;
    return value;
  }
  attribute() {
    const name = this.name();
    this.space();
    this.take('=');
    this.space();
    const quote = this.text[this.at];
    if (quote !== '"' && quote !== "'") throw invalid(`the value of '${name}' has no quotes`);
    this.at++;
    const raw = this.until(quote);
    if (raw.includes('<')) throw invalid(`the value of '${name}' holds a <`);
    return { name, value: decodeXmlText(raw.replaceAll(/\r\n|[\t\r\n]/g, ' ')) };
  }
  attributes() {
    const found = [];
    for (;;) {
      const spaced = this.space(),
        char = this.text[this.at];
      if (char === '>' || char === '/' || char === undefined) return found;
      if (!spaced) throw invalid(`a space is expected at position ${this.at}`);
      const attribute = this.attribute();
      if (found.some(({ name }) => name === attribute.name)) throw invalid(`'${attribute.name}' occurs twice`);
      found.push(attribute);
    }
  }
  // An element's start tag: its node, and whether content follows.
  open(parent) {
    if (++this.depth > MAX_DEPTH) throw xmlFailure(`The XML nests more than ${MAX_DEPTH} elements.`);
    this.take('<');
    const name = this.name(),
      element = this.node('element', parent, { name, children: [], attributes: [], empty: false }),
      attributes = this.attributes(),
      scope = new Map(parent.scope);
    for (const attribute of attributes) {
      if (attribute.name === 'xmlns') scope.set('', attribute.value);
      else if (attribute.name.startsWith('xmlns:')) scope.set(attribute.name.slice(6), attribute.value);
    }
    const { prefix, local } = splitName(name);
    Object.assign(element, { local, prefix, namespace: namespaceOf(scope, prefix), scope });
    element.attributes = attributes.map((attribute) => this.attributeNode(element, attribute));
    parent.children.push(element);
    element.empty = this.text[this.at] === '/';
    if (element.empty) this.at++;
    this.take('>');
    if (element.empty) this.depth--;
    return element;
  }
  attributeNode(element, { name, value }) {
    const { prefix, local } = splitName(name),
      declaration = name === 'xmlns' || prefix === 'xmlns';
    let namespace = prefix ? '' : null;
    if (declaration) namespace = XMLNS_NAMESPACE;
    else if (prefix) namespace = namespaceOf(element.scope, prefix);
    return this.node('attribute', element, { name, local, prefix, namespace: namespace ?? '', value, declaration });
  }
  close(element) {
    this.take('</');
    const name = this.name();
    if (name !== element.name) throw invalid(`'</${name}>' ends '<${element.name}>'`);
    this.space();
    this.take('>');
    this.depth--;
    return element.parent;
  }
  characters(parent) {
    const next = this.text.indexOf('<', this.at),
      stop = next < 0 ? this.text.length : next,
      raw = this.text.slice(this.at, stop);
    this.at = stop;
    if (raw.includes(']]>')) throw invalid("text holds ']]>'");
    const blank = BLANK.test(raw);
    if (parent.type === 'document') {
      if (!blank) throw invalid('text lies outside the root element');
      return;
    }
    if (!blank)
      parent.children.push(this.node('text', parent, { value: decodeXmlText(raw.replaceAll(/\r\n?/g, '\n')) }));
  }
  // The comment, processing instruction or CDATA section at the cursor; false when there is none.
  special(parent) {
    if (this.text.startsWith('<!--', this.at)) {
      this.at += 4;
      const value = this.until('--');
      this.take('>');
      parent.children.push(this.node('comment', parent, { value }));
      return true;
    }
    if (this.text.startsWith('<![CDATA[', this.at) && parent.type !== 'document') {
      this.at += 9;
      parent.children.push(this.node('text', parent, { value: this.until(']]>'), cdata: true }));
      return true;
    }
    if (this.text.startsWith('<?', this.at)) {
      this.at += 2;
      const name = this.name();
      if (name.toLowerCase() === 'xml') throw invalid('the XML declaration is not at the start');
      const value = this.until('?>').trimStart();
      parent.children.push(this.node('instruction', parent, { name, local: name, value }));
      return true;
    }
    if (this.text.startsWith('<!', this.at))
      throw xmlFailure('A document type definition (DTD) is not accepted in XML.');
    return false;
  }
}

function declarationOf(text) {
  const match = DECLARATION.exec(text);
  if (!match) {
    if (/^<\?xml[ \t\r\n?]/.test(text)) throw invalid('the XML declaration is malformed');
    return null;
  }
  const rest = match[3],
    encoding = /^[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*["']([\w.-]+)["']/.exec(rest),
    standalone = /[ \t\r\n]standalone[ \t\r\n]*=[ \t\r\n]*["'](yes|no)["']/.exec(rest);
  return {
    length: match[0].length,
    version: match[1] ?? match[2],
    ...(encoding ? { encoding: encoding[1] } : {}),
    ...(standalone ? { standalone: standalone[1] } : {}),
  };
}

/** The document node of one XML document; every node carries its document order and its parent. */
export function parseFlowXml(text) {
  const reader = new Reader(text),
    declaration = declarationOf(text),
    document = reader.node('document', null, {
      children: [],
      declaration,
      scope: new Map([['xml', XML_NAMESPACE]]),
    });
  for (let index = 0; index < text.length; index++) {
    const code = text.codePointAt(index);
    if (!isXmlCharacter(code)) throw invalid(`position ${index} holds a character that XML does not allow`);
    if (code > 0xffff) index++;
  }
  reader.at = declaration?.length ?? 0;
  let parent = document;
  while (reader.at < text.length) {
    if (text[reader.at] !== '<') reader.characters(parent);
    else if (text.startsWith('</', reader.at)) parent = closeElement(reader, parent);
    else if (!reader.special(parent)) parent = openElement(reader, parent, document);
  }
  if (parent !== document || !rootOf(document)) throw invalid('the root element is missing or not closed');
  return document;
}
function closeElement(reader, parent) {
  if (parent.type === 'document') throw invalid('an end tag has no start tag');
  return reader.close(parent);
}
function openElement(reader, parent, document) {
  if (parent === document && rootOf(document)) throw invalid('there is more than one root element');
  const element = reader.open(parent);
  return element.empty ? parent : element;
}
const rootOf = (document) => document.children.find(({ type }) => type === 'element');

/** The string value of a node, as XPath defines it. */
export function xmlNodeText(node) {
  if (typeof node.value === 'string') return node.value;
  return node.children
    .filter(({ type }) => type === 'text' || type === 'element')
    .map(xmlNodeText)
    .join('');
}

// The namespaces an element needs from its ancestors when its text stands alone.
function inheritedDeclarations(element) {
  const own = new Set(element.attributes.filter((item) => item.declaration).map(({ name }) => name));
  return [...element.scope]
    .filter(([prefix, uri]) => prefix !== 'xml' && uri && !own.has(prefix ? 'xmlns:' + prefix : 'xmlns'))
    .map(([prefix, uri]) => ({ name: prefix ? 'xmlns:' + prefix : 'xmlns', value: uri }));
}
function elementXml(element, inherited = []) {
  const attributes = [...element.attributes, ...inherited]
      .map(({ name, value }) => ` ${name}="${escapeAttribute(value)}"`)
      .join(''),
    content = element.children.map((child) => childXml(child)).join('');
  return element.empty
    ? `<${element.name}${attributes} />`
    : `<${element.name}${attributes}>${content}</${element.name}>`;
}
function childXml(node) {
  if (node.type === 'element') return elementXml(node);
  if (node.type === 'comment') return `<!--${node.value}-->`;
  if (node.type === 'instruction') return `<?${node.name}${node.value ? ' ' + node.value : ''}?>`;
  return node.cdata ? `<![CDATA[${node.value}]]>` : escapeText(node.value);
}
/** The XML text of an element or of a whole document (without its declaration). */
export const xmlNodeXml = (node) =>
  node.type === 'document' ? node.children.map(childXml).join('') : elementXml(node, inheritedDeclarations(node));

// ---- XML to JSON
const define = (target, name, value) =>
  Object.defineProperty(target, name, { value, enumerable: true, configurable: true, writable: true });
function jsonName(node) {
  if (node.type === 'text') return node.cdata ? '#cdata-section' : '#text';
  return node.type === 'instruction' ? '?' + node.name : node.name;
}
function elementJson(element) {
  const children = element.children.filter(({ type }) => type !== 'comment');
  if (!element.attributes.length) {
    if (!element.children.length) return element.empty ? null : '';
    if (element.children.length === 1 && children[0]?.type === 'text' && !children[0].cdata) return children[0].value;
  }
  const answer = {};
  for (const { name, value } of element.attributes) define(answer, '@' + name, value);
  return childrenJson(children, answer);
}
function childrenJson(children, answer) {
  const groups = new Map();
  for (const child of children) {
    const name = jsonName(child);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(child.type === 'element' ? elementJson(child) : child.value);
  }
  for (const [name, values] of groups) define(answer, name, values.length === 1 ? values[0] : values);
  return answer;
}
/** The JSON of an XML document. */
export function xmlToJson(document) {
  const answer = {},
    { declaration } = document;
  if (declaration) {
    const parts = ['version', 'encoding', 'standalone'].filter((name) => declaration[name]);
    define(answer, '?xml', Object.fromEntries(parts.map((name) => ['@' + name, declaration[name]])));
  }
  return childrenJson(
    document.children.filter(({ type }) => type !== 'comment'),
    answer,
  );
}

// ---- JSON to XML
const isObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !isExactNumeric(value);
function scalarText(value) {
  if (value == null) return '';
  if (isExactNumeric(value)) return value.value;
  if (typeof value === 'object')
    throw xmlFailure('xml() requires text, a number or a boolean as the value of a property.');
  return String(value);
}
function propertyXml(name, value, depth) {
  if (depth > MAX_DEPTH) throw xmlFailure(`xml() accepts at most ${MAX_DEPTH} nested properties.`);
  if (Array.isArray(value)) {
    if (value.some(Array.isArray)) throw xmlFailure('xml() does not accept an array inside an array.');
    return value.map((item) => propertyXml(name, item, depth)).join('');
  }
  if (name === '#text') return escapeText(scalarText(value));
  if (name === '#cdata-section') return `<![CDATA[${scalarText(value).replaceAll(']]>', ']]]]><![CDATA[>')}]]>`;
  const tag = encodeXmlName(name);
  if (value == null) return `<${tag} />`;
  if (!isObject(value)) return `<${tag}>${escapeText(scalarText(value))}</${tag}>`;
  const entries = Object.entries(value),
    attributes = entries
      .filter(([key]) => key.startsWith('@'))
      .map(([key, item]) => ` ${encodeXmlName(key.slice(1))}="${escapeAttribute(scalarText(item))}"`)
      .join(''),
    content = entries
      .filter(([key]) => !key.startsWith('@'))
      .map(([key, item]) => propertyXml(key, item, depth + 1))
      .join('');
  return `<${tag}${attributes}>${content}</${tag}>`;
}
/** The XML text of a JSON object with one root property; the result is read back, so it is always a valid document. */
export function jsonToXml(value) {
  const { '?xml': declaration, ...rest } = value,
    roots = Object.entries(rest);
  if (roots.length !== 1 || Array.isArray(roots[0][1]))
    throw xmlFailure('xml() requires an object with one root property that is not an array.');
  const parts = ['version', 'encoding', 'standalone'].filter((name) => declaration?.['@' + name]),
    head = parts.map((name) => ` ${name}="${escapeAttribute(scalarText(declaration['@' + name]))}"`).join(''),
    text = (parts.length ? `<?xml${head}?>` : '') + propertyXml(roots[0][0], roots[0][1], 1);
  parseFlowXml(text);
  return text;
}
