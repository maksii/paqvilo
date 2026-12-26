// The functions of the workflow definition language that encode and decode content: base64, data URIs, URI components, the parts
// of a URI, form data, multipart content and XML
// (https://learn.microsoft.com/azure/logic-apps/expression-functions-reference#conversion-functions and
// https://learn.microsoft.com/azure/logic-apps/logic-apps-content-type#converter-functions). Binary content is a content object
// { $content-type, $content }.
import { DataError } from './data-error.mjs';
import { isExactNumeric, parseExactJson } from './exact-numeric.mjs';
import { flowValueText } from './flow-actions.mjs';
import { JsonTextError, readJsonText } from './flow-json-text.mjs';
import {
  decodeXmlName,
  decodeXmlText,
  encodeXmlName,
  jsonToXml,
  parseFlowXml,
  xmlNodeText,
  xmlNodeXml,
  xmlToJson,
} from './flow-xml.mjs';
import {
  formDataFailure,
  jsonTextFailure,
  multipartFailure,
  parameterFailure,
  repeatedFieldFailure,
  xmlContentFailure,
  xpathContentFailure,
} from './flow-template-errors.mjs';
import { evaluateXPath } from './flow-xpath.mjs';
import { decodeContent, headerValue, isContentObject, wrappedText } from './http-content.mjs';
import { securityElementEscape } from './liquid-dotnet.mjs';

const fail = (message) => {
  throw new DataError(message, 400, 'LocalFlowExpression');
};
const BINARY = 'application/octet-stream';
const XML = 'application/xml;charset=utf-8';
const TEXT = 'text/plain;charset=utf-8';
const contentObject = (type, bytes, encoding) => ({
  '$content-type': type,
  $content: Buffer.from(bytes, encoding).toString('base64'),
});

/** The text of a value as string(), concat() and an interpolation write it: a content object is its decoded text. */
export const flowText = (value) => wrappedText(value) ?? flowValueText(value);

function requireString(value, name) {
  if (typeof value !== 'string') fail(`${name}() requires a string.`);
  return value;
}
// The bytes of a string or of a content object.
function bytesOf(value, name) {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  const content = isContentObject(value) ? decodeContent(value) : null;
  return content ? Buffer.from(content.bytes) : fail(`${name}() requires a string or binary content.`);
}

// ---- base64 and URI components. White space in base64 is ignored, and the text is padded to a multiple of 4 characters, as
// .NET Convert.FromBase64String takes it.
const BASE64 = /^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)?$/;
function base64Bytes(value, name) {
  const compact = requireString(value, name).replace(/\s+/g, '');
  if (!BASE64.test(compact)) fail(name + '() requires a valid base64 string.');
  return Buffer.from(compact, 'base64');
}
// A plus is a space, each run of %XX escapes is read as UTF-8 with U+FFFD for an invalid sequence, and a % that starts no escape
// stays, as .NET UrlDecode does.
const uriText = (value, name) =>
  requireString(value, name)
    .replaceAll('+', ' ')
    .replace(/(?:%[\da-f]{2})+/gi, (run) => Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8'));
// The local URI component contract uses RFC 3986 unreserved characters and UTF-8 escapes.
function encodeComponent(value, name) {
  if (typeof value !== 'string' || !value.isWellFormed()) fail(name + '() requires a well-formed string.');
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => '%' + char.codePointAt(0).toString(16).toUpperCase());
}

// ---- Data URIs
function dataUriContent(value, name) {
  const comma = requireString(value, name).indexOf(',');
  if (!/^data:/i.test(value) || comma < 0) return fail(`${name}() requires a data URI.`);
  const head = value.slice(5, comma),
    encoded = /;base64$/i.test(head),
    type = encoded ? head.slice(0, -7) : head,
    data = value.slice(comma + 1);
  // A data URI without a media type is text/plain in US-ASCII (RFC 2397).
  return contentObject(
    type.startsWith(';') || !type ? 'text/plain' + (type || ';charset=US-ASCII') : type,
    encoded ? base64Bytes(data, name) : Buffer.from(uriText(data.replaceAll('+', '%2B'), name), 'utf8'),
  );
}

// ---- URIs
function uriOf(value, name) {
  const text = requireString(value, name);
  return URL.canParse(text) ? new URL(text) : fail(`${name}() requires an absolute URI.`);
}
const DEFAULT_PORTS = { 'http:': 80, 'https:': 443, 'ftp:': 21, 'ws:': 80, 'wss:': 443 };
function uriPort(value) {
  const { port, protocol } = uriOf(value, 'uriPort');
  return port ? Number(port) : (DEFAULT_PORTS[protocol] ?? -1);
}

// ---- Form data and multipart content of an action or of the trigger
const fieldName = (part) => {
  const disposition = String(headerValue(part.headers, 'content-disposition') ?? ''),
    match = /;\s*name\s*=\s*(?:"((?:[^"\\]|\\[^])*)"|([^;\s]+))/i.exec(disposition);
  return match ? (match[1]?.replaceAll(/\\([^])/g, '$1') ?? match[2]) : null;
};
/** The values of a form field, for the function `name`: texts of form data, content objects of a multipart body. */
export function formValues(name, body, key) {
  if (typeof key !== 'string') return fail('The name of a form field must be a string.');
  if (Array.isArray(body?.$formdata))
    return body.$formdata.filter((field) => field?.key === key).map(({ value }) => value);
  if (Array.isArray(body?.$multipart))
    return body.$multipart.filter((part) => fieldName(part) === key).map((part) => part.body);
  throw formDataFailure(name, body);
}
/** The only value of a form field, for the function `name`. */
export function formValue(name, body, key) {
  const values = formValues(name, body, key);
  if (values.length > 1) throw repeatedFieldFailure(name, key);
  return values.length ? values[0] : fail(`The form data has no field named '${key}'.`);
}
/** The body of the part at a position (from 0) of a multipart body, for the function `name`. */
export function multipartBody(name, body, index) {
  if (!Array.isArray(body?.$multipart)) throw multipartFailure(name, body);
  if (!Number.isSafeInteger(index) || index < 0 || index >= body.$multipart.length)
    return fail('The body has no part with this index.');
  return body.$multipart[index].body;
}

// ---- XML and JSON
const mediaType = (content) => content.type.split(';')[0].trim().toLowerCase();
const isXml = (content) => /[/+]xml$/.test(mediaType(content));
// The kinds of content that xml() and json() refuse, by the names the service gives them.
const formKind = (content) => {
  const type = mediaType(content);
  if (type === 'application/x-www-form-urlencoded') return 'UrlEncodedFormData';
  return type.startsWith('multipart/') ? 'Multipart' : null;
};
const typedContent = (value) => (isContentObject(value) && value['$content-type'] ? decodeContent(value) : null);
// The XML text of a value: a text as it is, binary content without the byte order mark that names its encoding.
const xmlText = (value) => (typeof value === 'string' ? value : wrappedText(value)?.replace(/^\ufeff/, ''));
// xml() keeps XML content as it is and names any other content XML without reading it: only xpath() and json() parse it.
function xml([value]) {
  const content = typedContent(value);
  if (content) {
    const refused = formKind(content);
    if (refused) throw xmlContentFailure(refused);
    return isXml(content)
      ? contentObject(content.type, trimByteOrderMark([value]).$content, 'base64')
      : contentObject(XML, content.bytes);
  }
  const plain = xmlText(value);
  if (plain !== undefined) {
    parseFlowXml(plain);
    return contentObject(XML, plain);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || isExactNumeric(value))
    return fail('xml() requires XML text or an object.');
  return contentObject(XML, jsonToXml(value));
}
function json([value]) {
  const content = typedContent(value);
  if (content && isXml(content)) return xmlToJson(parseFlowXml(xmlText(value)));
  if (typeof value !== 'string' && (!content || formKind(content)))
    throw parameterFailure('json', 'a string or an XML', value);
  return jsonOfText(content ? wrappedText(value) : value);
}
function jsonOfText(text) {
  try {
    return parseExactJson(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) return fail('Invalid JSON expression value.');
  }
  try {
    return readJsonText(text);
  } catch (error) {
    if (error instanceof JsonTextError) throw jsonTextFailure(text, error.message);
    return fail('Invalid JSON expression value.');
  }
}
// An element answers as XML content, any other node as its text.
const nodeValue = (node) =>
  node.type === 'element' || node.type === 'document' ? contentObject(XML, xmlNodeXml(node)) : xmlNodeText(node);
function xpathDocument(value) {
  const text = xmlText(value);
  if (text === undefined) return fail('xpath() requires XML.');
  try {
    return parseFlowXml(text);
  } catch {
    throw xpathContentFailure();
  }
}
function xpath([value, expression]) {
  const result = evaluateXPath(xpathDocument(value), requireString(expression, 'xpath'));
  if (Array.isArray(result)) return result.map(nodeValue);
  if (typeof result === 'number' && !Number.isFinite(result))
    return fail('The XPath expression answers no finite number.');
  return result;
}

const MARKS = ['efbbbf', 'feff', 'fffe'].map((hex) => Buffer.from(hex, 'hex'));
function trimByteOrderMark([value]) {
  if (value == null) return '';
  if (typeof value === 'string') return value.replace(/^\ufeff/, '');
  const bytes = bytesOf(value, 'trimByteOrderMark'),
    mark = MARKS.find((candidate) => bytes.subarray(0, candidate.length).equals(candidate));
  return mark ? { ...value, $content: bytes.subarray(mark.length).toString('base64') } : value;
}

const base64 = ([value]) => bytesOf(value, 'base64').toString('base64');
const binary = ([value]) => contentObject(BINARY, bytesOf(value, 'binary'));
/** The functions of this module by their lower-case name, each (arguments) => value. */
export const CONTENT_FUNCTIONS = {
  base64,
  encodebase64: base64,
  base64tobinary: ([value]) => contentObject(BINARY, base64Bytes(value, 'base64ToBinary')),
  base64tojson([value]) {
    const text = base64Bytes(value, 'base64ToJson').toString('utf8');
    try {
      return parseExactJson(text);
    } catch {
      return fail('Invalid JSON expression value.');
    }
  },
  base64tostring([value]) {
    if (typeof value !== 'string') throw parameterFailure('base64ToString', 'a string', value);
    return base64Bytes(value, 'base64ToString').toString('utf8');
  },
  decodebase64: ([value]) => base64Bytes(value, 'decodeBase64').toString('utf8'),
  binary,
  datauri: ([value]) =>
    `data:${TEXT};base64,` + Buffer.from(requireString(value, 'dataUri'), 'utf8').toString('base64'),
  datauritobinary: ([value]) => dataUriContent(value, 'dataUriToBinary'),
  decodedatauri: ([value]) => dataUriContent(value, 'decodeDataUri'),
  datauritostring: ([value]) => wrappedText(dataUriContent(value, 'dataUriToString')),
  encodeuricomponent: ([value]) => encodeComponent(value, 'encodeUriComponent'),
  uricomponent: ([value]) => encodeComponent(value, 'uriComponent'),
  uricomponenttostring: ([value]) => uriText(value, 'uriComponentToString'),
  decodeuricomponent: ([value]) => uriText(value, 'decodeUriComponent'),
  uricomponenttobinary: ([value]) => contentObject(BINARY, uriText(value, 'uriComponentToBinary')),
  urihost: ([value]) => uriOf(value, 'uriHost').hostname,
  uripath: ([value]) => uriOf(value, 'uriPath').pathname || '/',
  uripathandquery([value]) {
    const { pathname, search } = uriOf(value, 'uriPathAndQuery');
    return (pathname || '/') + search;
  },
  uriport: ([value]) => uriPort(value),
  uriquery: ([value]) => uriOf(value, 'uriQuery').search,
  urischeme: ([value]) => uriOf(value, 'uriScheme').protocol.slice(0, -1),
  encodexmlname: ([value]) => encodeXmlName(requireString(value, 'encodeXmlName')),
  decodexmlname: ([value]) => decodeXmlName(requireString(value, 'decodeXmlName')),
  encodexmlvalue: ([value]) => securityElementEscape(requireString(value, 'encodeXmlValue')),
  decodexmlvalue: ([value]) => decodeXmlText(requireString(value, 'decodeXmlValue')),
  trimbyteordermark: trimByteOrderMark,
  xml,
  json,
  parse: json,
  xpath,
};
