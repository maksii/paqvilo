import { parseKeySegment } from './entity-reference.mjs';
import { DataError } from './data-error.mjs';
import { cookieEncode, webApiPagingCookie } from './fetchxml-engine.mjs';
import { dataverseReaderMessage } from './dataverse-reader-details.mjs';
import { appendObservedDataverseErrorTemplate } from './dataverse-error-templates.mjs';
import { ROUTE_KEY } from './dataverse-url.mjs';
import { uuidV5 } from './uuid-v5.mjs';
import { routingErrorBody } from './dataverse-query-names.mjs';
import { METADATA_ENTITY_TYPE_CSDL } from './dataverse-metadata-contracts.mjs';

export { missingKeyError } from './entity-reference.mjs';
export { contextUrl } from './dataverse-url.mjs';
export const BULK_ACTIONS = Object.freeze(['CreateMultiple', 'DeleteMultiple', 'UpdateMultiple', 'UpsertMultiple']);
// The versions the service answers (Microsoft Learn, Web API versions: v8.0 to v8.2 and v9.0 to v9.2; live cov2-cross version-v82).
export const VERSIONS = ['v8.0', 'v8.1', 'v8.2', 'v9.0', 'v9.1', 'v9.2'];
export const JSON_CONTENT_TYPE = 'application/json; odata.metadata=minimal';

const SOAP_PATH = '/XRMServices/2011/Organization.svc/web';
const DISCOVERY = /^\/api\/discovery\/v2\.0\/Instances(?:\((.*)\))?$/;
// The root and the version are read in any letter case; the version is echoed as written (live cov2-cross version-uppercase-v).
const DATA_PATH = /^\/api\/data\/(v\d+\.\d+)(?:\/(.*))?$/i;
const SEGMENT = new RegExp(String.raw`^([^()]+)(?:\(${ROUTE_KEY}\))?$`);
const IDENT = /^[A-Za-z_]\w*$/;
// Built-in names are capitalised; publisher-prefixed custom names (Pub_Fn) may contain underscores.
const FUNCTION_NAME = /^(?:Microsoft\.Dynamics\.CRM\.)?[A-Z]\w*$/;
const QUALIFIED = 'Microsoft.Dynamics.CRM.';
const CRM_NAME = /^Microsoft\.Dynamics\.CRM\.([A-Za-z_]\w*)$/;
const RELATIONSHIP_CAST = /^Microsoft\.Dynamics\.CRM\.((?:OneToMany|ManyToMany)RelationshipMetadata)$/;
const OPTION_SET_SEGMENTS = new Set(['OptionSet', 'GlobalOptionSet']);
export const METADATA_SETS = new Set([
  'EntityDefinitions',
  'RelationshipDefinitions',
  'GlobalOptionSetDefinitions',
  'ManagedPropertyDefinitions',
]);
const METADATA_SEGMENTS = new Set([
  'Attributes',
  'Keys',
  'OneToManyRelationships',
  'ManyToOneRelationships',
  'ManyToManyRelationships',
  // A structural collection (SecurityPrivilegeMetadata), addressed as a property path: it takes no key or further segment.
  'Privileges',
]);
const GUID = /^\{?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}?$/i;
const HEAD_ANNOTATIONS = ['@odata.context', '@odata.type', '@odata.id', '@odata.etag', '@odata.editLink'];
const NEXT_LINK = '@odata.nextLink';
const MAX_PAGE_SIZE = 5000;
const MAX_SEGMENT_LENGTH = 260;
// eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
const CONTROL_CHARACTER = /[\x00-\x1f\x7f]/;
// Marks an error object whose key order is already final (orderAnnotations must not move its annotations).
export const KEEP_ORDER = Symbol('keepOrder');

// Store code (DataError.code) -> [status, Dataverse error code].
const CODE_MAP = {
  NotFound: [404, '0x80040217'],
  UnknownEntity: [404, '0x8006088a'],
  UnsupportedQueryFunction: [501, '0x8006088a'],
  PermissionDenied: [403, '0x80040220'],
  InvalidKey: [400, '0x80040203'],
  InvalidAutoNumber: [400, '0x80040203'],
  InvalidLookup: [400, '0x80048d19'],
  InvalidValue: [400, '0x80044331'],
  PicklistValueOutOfRange: [400, '0x80044331'],
  DuplicateRecord: [412, '0x80060892'],
  PreconditionFailed: [412, '0x80060882'],
  PluginValidation: [400, '0x80040265'],
  LocalPluginInvalid: [400, '0x80040265'],
  LocalPluginQueryUnsupported: [501, '0x80040216'],
  NumericMetadataRequired: [501, '0x80040216'],
  ODataPermissionQueryUnsupported: [501, '0x80040216'],
  ServiceProtection: [429, '0x80072322'],
  PayloadTooLarge: [413, '0x8004418a'],
  RequestEntityTooLarge: [413, '0x8004418a'],
  InvalidBatch: [400, '0x80048d19'],
};
// Inner codes recognised from details.innerCode (the code is the inner code itself).
const INNER_STATUS = {
  '0x80040217': 404,
  '0x8006088a': 404,
  '0x80040220': 403,
  '0x80048306': 403,
  '0x80060882': 412,
  '0x80060892': 412,
  '0x8004430c': 400,
  '0x80044331': 400,
  '0x80040203': 400,
  '0x80048d19': 400,
  '0x80060888': 400,
  '0x80040265': 400,
  '0x80072322': 429,
  '0x8004418a': 413,
  '0x80072560': 401,
  '0x80040225': 401,
  '0x8004032c': 401,
  // Less common codes: where the native status is not known, 400 is a guess.
  '0x80040333': 412,
  '0x8004f502': 403,
  '0x8004f507': 403,
  '0x8004f504': 403,
  '0x80048d37': 403,
  '0x80072321': 429,
  '0x80072326': 429,
  '0x80044a02': 400,
  '0x80072553': 400,
  '0x80090487': 400,
  '0x80090017': 400,
  '0x80048d1a': 400,
  '0x8004032d': 400,
  '0x80048408': 400,
  '0x8004f00e': 400,
  '0x80044352': 400,
  '0x80044366': 400,
  '0x80060304': 400,
  '0x8006089b': 400,
  '0x80047013': 400,
  '0x80048340': 400,
  '0x80048331': 400,
  '0x80048d36': 400,
  '0x80041128': 400,
  '0x8004430d': 400,
  '0x80041102': 400,
  '0x80041130': 400,
  '0x8004e023': 400,
  '0x80040239': 400,
  '0x80041120': 400,
  '0x80072491': 400,
  '0x8004f01e': 400,
};

/** The text with its percent escapes decoded; a percent sign that starts none stays as it is. */
export const decodeEscapes = (text) =>
  text.replace(/(?:%[\da-f]{2})+/gi, (escapes) => Buffer.from(escapes.replaceAll('%', ''), 'hex').toString());
const decode = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
};
const invalid = (message) => ({ kind: 'invalid', message });
const QUERY_SYNTAX = 'Bad Request - Error in query syntax.';

/** Splits on `separator` outside quotes and brackets. */
function splitTop(text, separator) {
  const parts = [];
  let current = '',
    depth = 0,
    quoted = false;
  for (const ch of text) {
    if (ch === "'") quoted = !quoted;
    else if (!quoted && '([{'.includes(ch)) depth++;
    else if (!quoted && ')]}'.includes(ch)) depth--;
    if (ch === separator && !quoted && depth === 0) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  return parts;
}

function segment(text) {
  const match = SEGMENT.exec(text);
  return match ? { name: match[1], args: match[2] } : null;
}

/**
 * Key predicates may not use OData v3 guid'' literals, parameter aliases or braces, a named key's value included (live open38
 * form.alias, id.braces; cov9-odata-query filter.uppercaseGuidLiteral.keyed.named.braced).
 */
function keyProblem(text) {
  if (/^\s*guid'/i.test(text)) return `The key ${text.trim()} uses OData v3 syntax; OData v4 GUID keys are bare.`;
  if (/(^|[=,\s])@[A-Za-z_]/.test(text) || /(^|[=,])\s*\{/.test(text)) return QUERY_SYNTAX;
  return null;
}

// A metadata path: the set, its item, a segment below a table and its item, a cast, and a property with the segments
// below it (`below`, read by type in dataverse-metadata-paths.mjs; live open43 below.*).
function metadata(parts, unknown) {
  const [head, second] = parts;
  const last = parts.at(-1);
  if (parts.length > 1 && last.args === undefined && PATH_ENDS.has(last.name)) {
    const of = metadata(parts.slice(0, -1), unknown);
    return of.kind === 'metadataEntity' ? { ...of, final: last.name } : of;
  }
  // An empty key is the set itself (live open30 path.050).
  if (head.args === '' && parts.length === 1) return metadata([{ ...head, args: undefined }], unknown);
  if (head.args === '' || second?.args === '') return unknown;
  const problem = metadataKeyProblem(parts);
  if (problem) return invalid(problem);
  const result = {
    kind: 'metadataEntity',
    set: head.name,
    key: head.args ?? null,
    segment: null,
    segmentKey: null,
    cast: null,
  };
  if (parts.length === 1) return result;
  if (head.args === undefined) return metadataSetPath(parts, result, unknown);
  if (head.name !== 'EntityDefinitions') return metadataItemPath(parts, result, unknown);
  // A table's privileges are one of its properties.
  if (!METADATA_SEGMENTS.has(second.name) || (second.name === 'Privileges' && second.args === undefined))
    return withProperty(result, parts.slice(1), 'segment') ?? unknown;
  return tableSegmentPath(parts, result, unknown);
}

// An item is addressed by its id or by a named key.
function metadataKeyProblem(parts) {
  if (parts.some((part) => part.args !== undefined && !GUID.test(part.args) && !/^\s*\w+\s*=/.test(part.args)))
    return QUERY_SYNTAX;
  return parts[0].args === undefined ? null : keyProblem(parts[0].args);
}

/** The route with a property (named `as`) and the segments below it, or null when a segment has parentheses. */
function withProperty(route, [first, ...rest], as = 'property') {
  if (first.args !== undefined || !IDENT.test(first.name) || rest.some((part) => part.args !== undefined)) return null;
  return { ...route, [as]: first.name, ...(rest.length ? { below: rest.map((part) => part.name) } : {}) };
}

// The type of the items of a set without derived types: a cast to it names the set or item itself, any other is refused
// (live open43 managed.tail.*).
const FINAL_TYPES = { ManagedPropertyDefinitions: 'ManagedPropertyMetadata' };
function finalTypeCast(set, cast) {
  const type = FINAL_TYPES[set];
  if (!type || cast === type) return null;
  return invalid(
    `The type 'Microsoft.Dynamics.CRM.${cast}' specified in the URI is neither a base type nor a sub-type of the previously-specified type 'Microsoft.Dynamics.CRM.${type}'.`,
  );
}

let typeNames;
const metadataTypeNames = () =>
  (typeNames ??= new Set(
    [...METADATA_ENTITY_TYPE_CSDL.matchAll(/<(?:EntityType|ComplexType|EnumType) Name="(\w+)"/g)].map(
      ([, name]) => name,
    ),
  ));

// A set named without a key, then a cast or a segment.
function metadataSetPath(parts, result, unknown) {
  const [head, second] = parts;
  const cast = second.args === undefined ? CRM_NAME.exec(second.name)?.[1] : undefined;
  // RelationshipDefinitions/Microsoft.Dynamics.CRM.(OneToMany|ManyToMany)RelationshipMetadata
  if (parts.length === 2 && head.name === 'RelationshipDefinitions' && RELATIONSHIP_CAST.test(second.name))
    return { ...result, cast };
  // A cast that names no type of the metadata model is a syntax error (live cov-operations md-relationship-cast-nonexistent).
  if (parts.length === 2 && head.name === 'RelationshipDefinitions' && cast && !metadataTypeNames().has(cast))
    return invalid(QUERY_SYNTAX);
  if (METADATA_SEGMENTS.has(second.name)) return tableSegmentPath(parts, result, unknown);
  if (!FINAL_TYPES[head.name] || parts.length > 2 || second.args !== undefined) return unknown;
  // A property of a set is no path (live open43 managed.tail.set.LogicalName).
  if (!cast) return IDENT.test(second.name) ? invalid(QUERY_SYNTAX) : unknown;
  return finalTypeCast(head.name, cast) ?? result;
}

// (GlobalOptionSetDefinitions|RelationshipDefinitions|ManagedPropertyDefinitions)(k)[/Microsoft.Dynamics.CRM.X][/<Property>/...]
function metadataItemPath(parts, result, unknown) {
  const second = parts[1];
  if (second.args !== undefined) return unknown;
  const cast = CRM_NAME.exec(second.name)?.[1];
  const refused = cast ? finalTypeCast(result.set, cast) : null;
  if (refused) return refused;
  const route = cast && !FINAL_TYPES[result.set] ? { ...result, cast } : result;
  const rest = parts.slice(cast ? 2 : 1);
  if (!rest.length) return route;
  return withProperty(route, rest) ?? unknown;
}

// EntityDefinitions[(k)]/<Segment>[(k2)][/Microsoft.Dynamics.CRM.X[/OptionSet]][/<Property>/...]
// The type a segment is cast to, and the option set read from it.
function typedSegment(third, fourth) {
  const cast = third.args === undefined ? CRM_NAME.exec(third.name)?.[1] : undefined;
  const subSegment =
    cast && fourth?.args === undefined && OPTION_SET_SEGMENTS.has(fourth?.name) ? fourth.name : undefined;
  return { cast, subSegment };
}
function tableSegmentPath(parts, result, unknown) {
  const second = parts[1];
  if (second.name === 'Privileges')
    return second.args !== undefined || parts.length > 2 ? unknown : { ...result, segment: second.name };
  const segmentProblem = second.args === undefined ? null : keyProblem(second.args);
  if (segmentProblem) return invalid(segmentProblem);
  const route = { ...result, segment: second.name, segmentKey: second.args ?? null };
  if (parts.length === 2) return route;
  const { cast, subSegment } = typedSegment(parts[2], parts[3]);
  const typed = { ...route, ...(cast ? { cast } : {}), ...(subSegment ? { subSegment } : {}) };
  const at = 2 + Number(Boolean(cast)) + Number(Boolean(subSegment));
  // EntityDefinitions(k)/Attributes(k2)/Microsoft.Dynamics.CRM.X/OptionSet (or GlobalOptionSet)
  if (at === parts.length)
    return subSegment && (second.name !== 'Attributes' || second.args === undefined) ? unknown : typed;
  if (second.args === undefined) return unknown;
  return withProperty(typed, parts.slice(at)) ?? unknown;
}

/** Non-enumerable so existing collection/entity route objects keep their exact shape (deepEqual in the route tests). */
function withCandidate(route, name, params) {
  return Object.defineProperty(route, 'candidate', { value: { name, params }, enumerable: false });
}

function singleResource(head) {
  if (head.args === undefined) return withCandidate({ kind: 'collection', set: head.name }, head.name, '');
  return withCandidate({ kind: 'entity', set: head.name, key: head.args }, head.name, head.args);
}

// An annotation is read as the name of a property, which no table has.
const PATH_ENDS = new Set(['$count', '$ref', '$value']);
const PROPERTY_SEGMENT = /^(?:[A-Za-z_]\w*|@[\w.]+)$/;
function twoSegmentResource(head, second, unknown) {
  const set = head.name;
  const key = head.args;
  const bound = CRM_NAME.exec(second.name);
  if (bound)
    return {
      kind: second.args === undefined ? 'boundAction' : 'boundFunction',
      set,
      key: key ?? null,
      name: bound[1],
      params: second.args,
    };
  if (second.name === '$count' && second.args === undefined && key === undefined) return { kind: 'count', set };
  if (key === undefined && IDENT.test(second.name) && second.args === undefined) return invalid(QUERY_SYNTAX);
  if (key === undefined || !PROPERTY_SEGMENT.test(second.name) || second.args === '') return unknown;
  if (second.args === undefined) return { kind: 'property', set, key, segment: second.name };
  if (second.name.startsWith('@')) return unknown;
  const problem = keyProblem(second.args);
  if (problem) return invalid(problem);
  return { kind: 'member', set, key, segment: second.name, segmentKey: second.args };
}

function threeSegmentResource(head, second, third, unknown) {
  const set = head.name;
  const key = head.args;
  // The full metadata collection links address the generic bulk actions via their CSDL base type.
  if (
    key === undefined &&
    second.name === 'Microsoft.Dynamics.CRM.crmbaseentity' &&
    second.args === undefined &&
    third.args === undefined &&
    BULK_ACTIONS.includes(CRM_NAME.exec(third.name)?.[1])
  )
    return twoSegmentResource(head, third, unknown);
  if (key === undefined || !PROPERTY_SEGMENT.test(second.name) || third.args !== undefined) return unknown;
  if (second.args === undefined) {
    if (third.name === '$value') return { kind: 'value', set, key, segment: second.name };
    if (third.name === '$count') return { kind: 'navigationCount', set, key, segment: second.name };
    if (third.name === '$ref') return { kind: 'ref', set, key, segment: second.name };
  }
  if (third.name === '$ref' && second.args !== '' && !keyProblem(second.args))
    return { kind: 'navigationRef', set, key, segment: second.name, targetKey: second.args };
  // A member of a keyed navigation item, which only metadata reads (live cov-odata-query nav.collection.keyedProperty).
  if (second.args && !keyProblem(second.args) && IDENT.test(third.name))
    return {
      kind: 'navigationMember',
      set,
      key,
      segment: second.name,
      segmentKey: second.args,
      property: third.name,
      message: unknown.message,
    };
  return unknown;
}

function singleSpecialResource(head, count) {
  if (count === 1 && head.args === undefined && head.name === '$metadata') return { kind: 'metadata' };
  if (count === 1 && head.args === undefined && head.name === '$batch') return { kind: 'batch' };
  if (count === 1 && FUNCTION_NAME.test(head.name)) {
    // A namespace-qualified name is marked: the service finds none of them (dataverse-api.mjs assertUnqualifiedUnbound).
    if (head.name.startsWith(QUALIFIED))
      return { kind: 'function', name: head.name.slice(QUALIFIED.length), params: head.args, qualified: true };
    return { kind: 'function', name: head.name, params: head.args };
  }
  if (count === 1 && head.args === '' && IDENT.test(head.name))
    return withCandidate({ kind: 'function', name: head.name, params: '' }, head.name, '');
  return null;
}

// The suffixes a segment below a row ends with; any other `$` name is read as a member the segment does not have
// (live cov-odata-query case.valueSegment, case.refSegment: `$VALUE`, `$REF`).
const PATH_SUFFIXES = new Set(['$value', '$count', '$ref']);
function navigationPropertyPath(parts) {
  const [, second, third, tail] = parts;
  if (parts.length !== 3 && parts.length !== 4) return false;
  if (tail && (tail.args !== undefined || !(IDENT.test(tail.name) || ['$value', '$count'].includes(tail.name))))
    return false;
  return (
    IDENT.test(second.name) &&
    !PATH_SUFFIXES.has(third.name) &&
    !third.name.startsWith('Microsoft.Dynamics.CRM.') &&
    second.args === undefined &&
    third.args === undefined
  );
}

// The invalid route of a key that cannot be read; null when the key is readable or absent.
function keyProblemResource(head, count) {
  const key = head.args;
  const problem = key ? keyProblem(key) : null;
  if (!problem) return null;
  // A single segment may name an operation: the route keeps its candidate, and the router runs that operation if one is registered.
  if (count === 1) return withCandidate(invalid(problem), head.name, key);
  return invalid(problem);
}

// A property of a keyed row's navigation: set(key)/navigation/property, with an optional $value or other tail.
function navigationPathResource(parts) {
  const [head, second, third, tail] = parts;
  return {
    kind: 'navigationPath',
    set: head.name,
    key: head.args,
    segment: second.name,
    property: third.name,
    raw: tail?.name === '$value',
    ...(tail ? { tail: tail.name } : {}),
  };
}

function resource(rest, path) {
  if (rest === '') return { kind: 'service' };
  const unknown = { kind: 'unknown', message: `No HTTP resource was found that matches the request URI '${path}'.` };
  const parts = splitTop(rest, '/').map(segment);
  if (parts.includes(null)) return unknown;
  const [head, second, third] = parts;
  const count = parts.length;
  if (METADATA_SETS.has(head.name)) return metadata(parts, unknown);
  const special = singleSpecialResource(head, count);
  if (special) return special;
  if (!IDENT.test(head.name)) return unknown;
  // One segment may also name an operation: the router resolves `candidate` against the registry before treating it as a set.
  if (head.args === '') return unknown;
  const key = head.args;
  const refused = keyProblemResource(head, count);
  if (refused) return refused;
  if (count === 1) return singleResource(head);
  if (count === 2) return twoSegmentResource(head, second, unknown);
  if (key && navigationPropertyPath(parts)) return navigationPathResource(parts);
  if (count === 3) return threeSegmentResource(head, second, third, unknown);
  return unknown;
}

/** Parses a /api/data/vX.Y path (or the SOAP and discovery endpoints); null when it is not one of them. */
export function parseDataverseRoute(pathname) {
  const path = String(pathname ?? '');
  if (path === SOAP_PATH) return { kind: 'soap' };
  const discovery = DISCOVERY.exec(path);
  if (discovery)
    return { kind: 'discovery', key: discovery[1] == null ? null : (decode(discovery[1]) ?? discovery[1]) };
  const data = DATA_PATH.exec(path);
  if (!data || !VERSIONS.includes(data[1].toLowerCase())) return null;
  const version = data[1];
  if ((data[2] ?? '').split('/').some((part) => part.length > MAX_SEGMENT_LENGTH)) {
    return { version, kind: 'invalid', status: 400, message: 'Bad Request - Invalid URL' };
  }
  const rest = decode(data[2] ?? '');
  // A key that is never closed (live open8 place.invalid).
  if (rest !== null && /^[A-Za-z_][\w.]*\([^()']*$/.test(rest))
    return { version, kind: 'invalid', unclosed: true, message: 'Bad Request - Error in query syntax.' };
  if (rest === null) return { version, kind: 'invalid', message: 'The request URI is not valid.' };
  const parsed = resource(rest, path);
  const route = { version, ...parsed };
  // The spread drops the non-enumerable candidate, so it is copied across explicitly.
  if (parsed.candidate) withCandidate(route, parsed.candidate.name, parsed.candidate.params);
  return route;
}

/** Key text is echoed in headers (Location, OData-EntityId), so control characters are a 400. */
function assertKeyText(text) {
  if (CONTROL_CHARACTER.test(String(text ?? ''))) {
    throw new DataError('Invalid URI: the key segment contains control characters.', 400, 'InvalidRequest', {
      innerCode: '0x80060888',
      route: true,
    });
  }
}

// The tokens of a key as its reader takes them: a quoted text, a name, a number with its sign or one character, each with its
// position in "(key)".
const KEY_TOKEN = /[a-z_][\w.]*|-?\d+(?:\.\d+)?|./isy;
const KEY_LITERAL = /'(?:[^']|'')*'/y;
export function* keyTokens(key) {
  for (let at = 0; at < key.length;) {
    KEY_LITERAL.lastIndex = KEY_TOKEN.lastIndex = at;
    const [text] = KEY_LITERAL.exec(key) ?? KEY_TOKEN.exec(key);
    at += text.length;
    if (text.trim()) yield { text, position: at - text.length + 1 };
  }
}
export function keyTokenKind(token) {
  if (/^[a-z_]/i.test(token)) return 'name';
  if (token === '=' || token === ',') return token;
  return /^-?\d|^'.*'$/s.test(token) ? 'value' : 'other';
}
const KEY_NAME = /^[A-Za-z_]\w*$/;
const KEY_LITERALS = new Set(['true', 'false', 'null', 'INF', 'NaN']);
/**
 * A bare name in a key is no key value: the URI parser refuses it before the row or an operation bound to it is read (live
 * cov2-odata-query setup.nonAdminUser.roles, .baselineAccess, .traceAccess: systemusers(missing)). Null for any other text.
 */
export function keyNameError(text) {
  const key = String(text ?? '').trim();
  if (!KEY_NAME.test(key) || KEY_LITERALS.has(key)) return null;
  return new DataError('Bad Request - Error in query syntax.', 400, 'InvalidRequest', {
    innerCode: '0x80060888',
    route: true,
  });
}
// Where the reader of a list of key values stops: the position of the first token after a whole value that is no ',' (or an
// '=' after a name), 'read' when it reads every token, null for a text it does not model. A value may follow the prefixes
// not and - (live cov3-odata-query key.malformedGuid: "(00000000-0000-…)" stops at 9, the "-0000" after "00000000";
// key.numericAndCompactKey.compact stops at the name after the digits).
const KEY_PREFIXES = new Set(['not', '-']);
/* NOSONAR: a stop position, 'read' or null, which keySyntaxError tells apart */ function keyStop(key) {
  let last = ',';
  for (const { text, position } of keyTokens(key)) {
    const kind = keyTokenKind(text);
    if (last !== ',' && last !== '=') {
      if (kind !== ',' && !(kind === '=' && last === 'name')) return position;
      last = kind;
    } else if (!KEY_PREFIXES.has(text)) {
      if (kind !== 'name' && kind !== 'value') return null;
      last = kind;
    }
  }
  return last === 'name' || last === 'value' ? 'read' : null;
}
/**
 * A key that is not a GUID is a syntax error (400 0x80060888), not a missing row. Where the key reader stops, the message names
 * the position in "(key)"; a key it reads whole, a value of another type than the id (12345, true, a quoted GUID), is a
 * query syntax error (live cov3-odata-query key.numericAndCompactKey, key.malformedGuid.quoted). A text the reader is not
 * modelled for keeps the second hyphen of "(key)" when it has two or more, and otherwise null, which callers keep as their
 * own "Invalid argument." (0x80040203).
 */
export function keySyntaxError(text) {
  const key = String(text ?? '').trim();
  const named = keyNameError(key);
  if (named) return named;
  if (GUID.test(key) || key.includes('=')) return null;
  const wrapped = `(${key})`;
  const stop = keyStop(key);
  if (stop === 'read')
    return new DataError('Bad Request - Error in query syntax.', 400, 'InvalidRequest', {
      innerCode: '0x80060888',
      route: true,
    });
  if (stop == null && (key.match(/-/g) ?? []).length < 2) return null;
  const position = stop ?? wrapped.indexOf('-', wrapped.indexOf('-') + 1);
  return new DataError(`')' or ',' expected at position ${position} in '${wrapped}'.`, 400, 'InvalidRequest', {
    innerCode: '0x80060888',
    route: true,
  });
}

/** Key predicate text: GUID -> { id }, alternate key pairs -> { alternate }, otherwise null. */
export function parseKey(text) {
  assertKeyText(text);
  const value = String(text ?? '').trim();
  const guid = GUID.exec(value);
  if (guid) return { id: guid[1].toLowerCase() };
  try {
    const alternate = parseKeySegment(value);
    return alternate ? { alternate } : null;
  } catch {
    return null;
  }
}

/** Key text as a context URL writes it: an id in lower case without its name, one other value without its name (live open41). */
export function canonicalKey(mapping, text) {
  const parsed = parseKey(text);
  if (parsed?.id) return parsed.id;
  if (Object.keys(parsed?.alternate ?? {}).length !== 1) return text;
  // The text after `name=` without its surrounding white space (trim strips the \s set).
  const name = /^\s*\w+\s*=/.exec(text);
  const value = name ? text.slice(name[0].length).trim() : text;
  return Object.hasOwn(parsed.alternate, mapping.idColumn) ? value.toLowerCase() : value;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(text.replaceAll("'", '"'));
    } catch {
      return text;
    }
  }
}

/** Literal value: string, number, boolean, enum member, JSON array/object, or raw text. */
function literal(raw) {
  const text = raw.trim();
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  const quoted = /^'((?:[^']|'')*)'$/.exec(text);
  if (quoted) return quoted[1].replaceAll("''", "'");
  const enumMember = /^[A-Za-z_][\w.]*'((?:[^']|'')*)'$/.exec(text);
  if (enumMember) return enumMember[1].replaceAll("''", "'");
  if (/^[[{]/.test(text)) return parseJson(text);
  return text;
}

/** Function parameters: inline literals, or @alias values from the query string (null when unresolved). */
export function parseFunctionParameters(text, searchParams) {
  const params = {};
  if (text == null || String(text).trim() === '') return params;
  for (const piece of splitTop(String(text), ',')) {
    const eq = piece.indexOf('=');
    if (eq < 0) continue;
    const name = piece.slice(0, eq).trim();
    const raw = piece.slice(eq + 1).trim();
    if (raw.startsWith('@')) {
      const value = searchParams?.get?.(raw);
      params[name] = value == null ? null : literal(value.trim());
    } else params[name] = literal(raw);
  }
  return params;
}

/** First backslash outside a quoted-string, or an unterminated quote; null when the header is well formed. */
function preferMalformed(text) {
  const nameAt = (start) => /^\s*([A-Za-z][\w.-]*)/.exec(text.slice(start))?.[1] ?? null;
  let start = 0; // where the current preference begins
  let quote = null; // { at, preference } while inside a quoted-string
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '"') quote = { at: i, preference: nameAt(start) };
    else if (ch === '\\')
      return {
        preference: nameAt(start),
        position: i,
        detail: String.raw`the escape character '\' is not inside a quoted-string`,
      };
    else if (ch === ',' || ch === ';') start = i + 1;
  }
  return quote && { preference: quote.preference, position: quote.at, detail: 'the quoted-string is not terminated' };
}

/** OData include-annotations matcher: names, namespace.* patterns, * and -exclusions. */
export function annotationMatcher(value) {
  const patterns = String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const matches = (pattern, term) => {
    const p = pattern.toLowerCase(),
      t = term.toLowerCase();
    return p === '*' || p === t || (p.endsWith('.*') && t.startsWith(p.slice(0, -1)));
  };
  return (term) =>
    patterns.some((pattern) => !pattern.startsWith('-') && matches(pattern, term)) &&
    !patterns.some((pattern) => pattern.startsWith('-') && matches(pattern.slice(1), term));
}

/** Prefer header (string or array; comma or semicolon separated). A malformed header gets prefer.malformed. */
export function parsePrefer(header) {
  const text = Array.isArray(header) ? header.join(',') : String(header ?? '');
  const prefer = {
    annotations: null,
    maxPageSize: null,
    representation: false,
    continueOnError: false,
    trackChanges: false,
    respondAsync: false,
    raw: text,
  };
  let returnSeen = false;
  for (const [, name, quoted, bare] of text.matchAll(/([A-Za-z][\w.-]*)(?:\s*=\s*(?:"([^"]*)"|([^,;\s"]*)))?/g)) {
    const value = (quoted ?? bare ?? '').trim();
    applyPreference(
      prefer,
      name.toLowerCase(),
      value,
      () => returnSeen,
      (value) => (returnSeen = value),
    );
  }
  const malformed = preferMalformed(text) ?? annotationPatternProblem(text, prefer.annotations);
  if (malformed) prefer.malformed = { ...malformed, raw: text };
  else if (preferParameterOutsideCallback(text)) prefer.invalid = true;
  return prefer;
}

/**
 * Whether a preference other than odata.callback carries a ';' parameter. Dataverse refuses such a header with
 * 400 0x80060888 'Invalid prefer header', the Microsoft Learn form 'odata.maxpagesize=3; odata.include-annotations="*"'
 * included (live cov8-odata-query prefer.semicolonSeparated and its variants); odata.callback; url="..." is its own form.
 */
function preferParameterOutsideCallback(text) {
  let start = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (ch === ',') start = i + 1;
    else if (ch === ';' && !/^\s*odata\.callback\s*$/i.test(text.slice(start, i))) return true;
  }
  return false;
}

// An include-annotations name whose * is neither the whole name nor a whole last segment ("ErrorDetails*", the form Microsoft
// Learn documents) fails the service with the empty 500 page of a malformed Prefer, on reads and writes alike (live cov8-cross
// cross.error-annotations-documented-prefer-forms, .create, .read and .errordetails-alone*); "ErrorDetails.*" is served.
function annotationPatternProblem(text, annotations) {
  const bad = [annotations]
    .flat()
    .find((name) => typeof name === 'string' && name.includes('*') && !/^-?(?:[^*]+\.)?\*$/.test(name));
  if (bad === undefined) return null;
  return {
    preference: 'odata.include-annotations',
    position: text.indexOf(bad),
    detail: 'its pattern is not supported',
  };
}

function applyPreference(prefer, name, value, getReturnSeen, setReturnSeen) {
  switch (name) {
    case 'odata.include-annotations': {
      const names = value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      if (names.length === 1 && names[0] === '*') prefer.annotations = '*';
      else if (names.length) prefer.annotations = names;
      else prefer.annotations = null;
      break;
    }
    case 'odata.maxpagesize':
      // 0 pages with the default size but is echoed in Preference-Applied; anything that is not a 32-bit integer is refused by the collection read (405).
      // A direct Dataverse read pages a negative size as 0 (live open5 size.*.negative).
      if (/^-\d+$/.test(value) && Number(value) >= -2147483648) prefer.maxPageSizeNegative = value;
      else if (!value) prefer.maxPageSizeEmpty = true;
      else if (!/^\d+$/.test(value) || Number(value) > 2147483647) prefer.maxPageSizeInvalid = value;
      else if (Number(value) > 0) prefer.maxPageSize = Number(value);
      else prefer.maxPageSizeZero = true;
      break;
    case 'return':
      // A conflicting duplicate does not override the first return preference.
      if (!getReturnSeen()) prefer.representation = value.toLowerCase() === 'representation';
      setReturnSeen(true);
      break;
    case 'odata.continue-on-error':
      prefer.continueOnError = true;
      break;
    case 'odata.track-changes':
      prefer.trackChanges = true;
      break;
    case 'respond-async':
      prefer.respondAsync = true;
      break;
  }
}

export const pageSizeError = () =>
  new DataError('Prefer Odata.maxpagesize value should be 32 bit integer.', 405, 'InvalidRequest', {
    innerCode: '0x80060888',
    httpStatus: 405,
    route: true,
  });

/**
 * The answer to a malformed Prefer header (from parsePrefer(...).malformed). An escaped quote outside a quoted-string in
 * odata.include-annotations is the documented 400 envelope (Microsoft Learn, Web API client errors); in another preference
 * (live cov5-writes writes.r5-prefer-escaped-quote-on-write: return), an unterminated quoted-string or another backslash
 * outside one fails the service with an empty 500 page and no OData headers (live cov2-odata-query prefer.malformedQuote,
 * prefer.malformedBackslash).
 */
export function preferMalformedResponse(malformed) {
  const { preference, position, detail, raw } = malformed;
  if (
    raw?.[position] !== '\\' ||
    raw[position + 1] !== '"' ||
    preference?.toLowerCase() !== 'odata.include-annotations'
  )
    return {
      status: 500,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'OData-Version': null,
        req_id: null,
        'x-ms-dop-hint': null,
      },
      body: '',
    };
  return {
    status: 400,
    body: {
      Message: `Error identified on the '${preference ?? ''}' value inside the 'Prefer' header. Refer to the following link for more details: https://go.microsoft.com/fwlink/?linkid=2300109. See exception message for more details 'An error occurred when parsing the HTTP header 'Prefer'. The header value '${raw}' is incorrect at position '${position}' because ${detail}.'.`,
      ErrorCode: '0x80097303',
    },
  };
}

// The annotation names the service knows: only these are echoed (live open3 prefer.*: paging names and unknown names are not).
const ECHOED_ANNOTATIONS = new Set([
  '*',
  '-*',
  'Microsoft.Dynamics.CRM.*',
  'Microsoft.Dynamics.CRM.associatednavigationproperty',
  'Microsoft.Dynamics.CRM.lookuplogicalname',
  'OData.Community.Display.V1.*',
  'OData.Community.Display.V1.FormattedValue',
  // Echoed on a read whether or not anything applied (live cov8-cross cross.error-annotations-documented-prefer-forms.helplink.read,
  // .helplink-alone.read, .errordetails-dot.read); an unknown name of that namespace is not (.unknown.read).
  'Microsoft.PowerApps.CDS.HelpLink',
  'Microsoft.PowerApps.CDS.ErrorDetails.*',
]);

/**
 * Preference-Applied echo: only what the response actually applied, in native order (return=representation first).
 * maxpagesize (0 to 5,000) needs a paged response; track-changes only when a delta link was issued.
 * continue-on-error (native omits it, batch included) and respond-async are never echoed.
 */
export function preferenceApplied(prefer = {}, { paged = false, tracked = false } = {}) {
  const applied = [];
  if (prefer.representation) applied.push('return=representation');
  if (prefer.annotations) {
    const names = [prefer.annotations].flat().filter((name) => ECHOED_ANNOTATIONS.has(name));
    if (names.length) applied.push(`odata.include-annotations="${names.join(',')}"`);
  }
  const pageSize = prefer.maxPageSize ?? (prefer.maxPageSizeZero ? 0 : (prefer.maxPageSizeNegative ?? null));
  if (paged && pageSize != null && pageSize <= MAX_PAGE_SIZE) applied.push(`odata.maxpagesize=${pageSize}`);
  if (tracked && prefer.trackChanges) applied.push('odata.track-changes');
  return applied.length ? applied.join(', ') : null;
}

const urlOf = (origin, version, set, key) => `${origin}/api/data/${version}/${set}(${key})`;
/** Header-safe: encodeURI leaves ' = , ( ) as they are, and # and ? would end the path, so they are encoded too. */
export function entityUrl(origin, version, set, keyText) {
  const key = encodeURI(String(keyText ?? '').toWellFormed())
    .replaceAll('#', '%23')
    .replaceAll('?', '%3F');
  return urlOf(origin, version, set, key);
}
/**
 * The headers that name a written record by the key text of the request (live open38 char.*): Location escapes the characters
 * a URL has no place for, OData-EntityId only %. The service reads the UTF-8 bytes of the latter as Windows-1252 and writes
 * that text as UTF-8 again. A header value is written one byte a character, so the text is given as its bytes.
 */
export function writtenKeyHeaders(origin, version, set, keyText) {
  const text = String(keyText ?? '').toWellFormed();
  const misread = new TextDecoder('windows-1252').decode(Buffer.from(text.replaceAll('%', '%25'), 'utf8'));
  return {
    'OData-EntityId': urlOf(origin, version, set, Buffer.from(misread, 'utf8').toString('latin1')),
    Location: urlOf(origin, version, set, encodeURI(text)),
  };
}

const upperGuid = (id) => String(id).replace(/[{}]/g, '').toUpperCase();
const lowerGuid = (id) => String(id).replace(/[{}]/g, '').toLowerCase();

const XML_ATTRIBUTE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

/**
 * Raw paging cookie: the pagingcookie attribute is percent-encoded twice, with lowercase escapes.
 * orderColumns ([{ name, last, first }], optional; orderColumn for one): the $orderby columns' values, in order, which
 * come before the id element, as the paging cookie carries them (data about the first and last record). lastEmpty marks an
 * empty text, which Dataverse never stores and the cookie otherwise writes like null.
 * A column whose name is not an XML name (a navigation path) is left out.
 */
export function encodeSkipToken({
  pageNumber,
  lastId,
  firstId,
  idColumn,
  countOfRecords,
  parent,
  orderColumn,
  orderColumns = orderColumn ? [orderColumn] : [],
  lowerIds = false,
}) {
  const id = (value) => (lowerIds ? lowerGuid(value) : upperGuid(value));
  const count = countOfRecords == null ? '' : ` countOfRecords="${countOfRecords}"`;
  const attribute = (value) => String(value ?? '').replace(/[&<>"]/g, (ch) => XML_ATTRIBUTE[ch]);
  const orderAttribute = (name, value) => (value === null ? `${name}null="1"` : `${name}="${attribute(value)}"`);
  const order = orderColumns
    .filter((column) => /^[A-Za-z_][\w.-]*$/.test(column.name) && column.name !== idColumn)
    .map(
      (column) =>
        `<${column.name} ${orderAttribute('last', column.last)} ${orderAttribute('first', column.first)}${column.lastEmpty ? ' lastempty="1"' : ''} />`,
    )
    .join('');
  const related = parent
    ? ` parentEntityId="${attribute(lowerGuid(parent.id))}" parentAttributeName="${attribute(parent.attribute)}" parentEntityObjectTypeCode="${attribute(parent.typeCode)}"`
    : '';
  const inner = `<cookie page="${pageNumber - 1}"${count}${related}>${order}<${idColumn} last="{${id(lastId)}}" first="{${id(firstId)}}" /></cookie>`;
  return webApiPagingCookie(inner, pageNumber - 1);
}

const QUERY_ESCAPES = { '%': '%25', '<': '%3C', '>': '%3E', '"': '%22', ' ': '%20' };

/**
 * nextLink $skiptoken value, in the native form. Escapes only % < > " and space.
 * Pass the cookie as the query decodes it: decodeURIComponent(encodeSkipToken(state)).
 */
export function skipTokenQueryValue(token) {
  return String(token ?? '').replace(/[%<>" ]/g, (ch) => QUERY_ESCAPES[ch]);
}

// The caller's query without paging tokens, followed by one token parameter.
// A nextLink preserves the list separators in $select and $orderby. A deltaLink keeps the caller's $select raw.
const applyLinkText = (text, native) => {
  const kept = text.replaceAll('%2C', ',').replaceAll('%2F', '/');
  return native ? kept.replaceAll('%3A', ':') : kept;
};
export function linkOf(c, base, name, token, { raw = false } = {}) {
  const query = new URLSearchParams((c.written ?? c.url).searchParams);
  // The first delta link of a table does not repeat its expansions (live open21 option.*).
  if (name === '$deltatoken' && c.trackingStarts) query.delete('$expand');
  query.delete('$skiptoken');
  query.delete('$deltatoken');
  const native = c.dataverseHttpReader && !c.portal;
  const text = [...query]
    .filter(([key, value]) => !(native && key === '$select' && value === ''))
    .map(([key, value]) => {
      // The SELECT is repeated as it was sent.
      if (key === 'sql') {
        const [, sent] = /[?&](sql=[^&]*)/.exec(c.url.search) ?? [];
        if (sent) return sent.replaceAll('%27', "'");
      }
      const text = (raw ? value : encodeURIComponent(value)).replaceAll('%24', '$');
      if (key.startsWith('@') && c.dataverseHttpReader && !c.portal) return `${key}=${text.replaceAll('%2C', ',')}`;
      // A direct read's $apply keeps its colons as well (live cov13-odata-query apply.same.page1).
      if (key === '$apply') return `${key}=${applyLinkText(text, native)}`;
      if (key === '$expand' && native)
        return `${key}=${text.replaceAll('%2C', ',').replaceAll('%3D', '=').replaceAll('%3B', ';')}`;
      if (key === '$orderby' && native) return `${key}=${text.replaceAll('%2C', ',').replaceAll('%2F', '/')}`;
      return `${key}=${key === '$select' || key === '$orderby' ? text.replaceAll('%2C', ',') : text}`;
    })
    .join('&');
  return base + '?' + (text ? text + '&' : '') + name + '=' + token;
}
// The token is passed to skipTokenQueryValue after one decode: its inner pagingcookie stays percent-encoded.
export const nextLinkOf = (c, base, token) =>
  linkOf(c, base, '$skiptoken', skipTokenQueryValue(decodeURIComponent(token)));

/**
 * The cookie of a page read with change tracking. It names row versions instead of a row: the one the whole read started at
 * (maxTimestamp) and the last row's own (lastSyncedTimestamp).
 */
export function encodeTrackedToken({ pageNumber, table, max, last, min = 0 }) {
  const inner = `<cookie><${table} minTimestamp="${min}" maxTimestamp="${max}" lastSyncedTimestamp="${last}" syncState="1" /></cookie>`;
  // Unlike a key cookie, this one is percent-encoded once inside the outer cookie (live open changes.page1).
  return `<cookie pagenumber="${pageNumber}" pagingcookie="${cookieEncode(inner)}" istracking="True" />`;
}
/**
 * lastSyncedTimestamp for a last row its version does not single out: one without a version (a portal row) or with the
 * version of another row. The cookie only takes digits there, so the version ('' for none), the row's key and, on an elastic
 * table, its partition travel as one number, longer than any version. trackedRow reads it back; null for a plain version.
 */
export function trackedRowMark(version, id, partition) {
  const parts = [version ?? '', id, partition ?? ''].map((part) => encodeURIComponent(String(part).toWellFormed()));
  // A missing partition uses the original empty slot. An explicit empty string is a distinct partition.
  if (partition === '') parts.push('empty');
  const text = parts.join(':').padStart(TRACKED_ROW_LENGTH);
  return BigInt(`0x01${Buffer.from(text, 'utf8').toString('hex')}`).toString();
}
const TRACKED_ROW_LENGTH = 16;
function trackedRow(digits) {
  if (digits.length <= 20) return null;
  const text = Buffer.from(BigInt(digits).toString(16).slice(1), 'hex').toString('utf8').trimStart();
  const parts = text.split(':').map(decode);
  const empty = parts.length === 4 && parts[2] === '' && parts[3] === 'empty';
  if ((!empty && parts.length !== 3) || parts.includes(null)) return null;
  return { version: parts[0], id: parts[1], partition: empty ? { empty: true } : parts[2] };
}

/**
 * { pageNumber, max, last } of an encodeTrackedToken cookie, raw or percent-encoded; null for any other. `row` is the last
 * row where its mark names one (trackedRowMark).
 */
export function decodeTrackedToken(text) {
  const raw = String(text ?? '').trim();
  const outer = /<cookie\s+pagenumber="(\d+)"\s+pagingcookie="([^"]*)"\s+istracking="True"/.exec(
    raw.startsWith('<') ? raw : (decode(raw) ?? ''),
  );
  const inner = outer && decode(outer[2]);
  const marks = inner && /\smaxTimestamp="(\d+)"\s+lastSyncedTimestamp="(\d+)"/.exec(inner);
  if (!marks) return null;
  const row = trackedRow(marks[2]);
  return { pageNumber: Number(outer[1]), max: Number(marks[1]), last: Number(marks[2]), ...(row ? { row } : {}) };
}

/** Accepts the raw cookie or its single percent-encoded form (as in an @odata.nextLink query). */
export function decodeSkipToken(text) {
  let raw = String(text ?? '').trim();
  const encoded = !raw.startsWith('<');
  if (encoded) {
    const decoded = decode(raw);
    if (!decoded) return null;
    raw = decoded;
  }
  const outer = /<cookie\s+pagenumber="(\d+)"\s+pagingcookie="([^"]*)"/.exec(raw);
  // A cookie that names only its page reads that page by its number (live cov-odata-query paging.skiptoken.pageNumberOnly).
  const numberOnly = outer ? null : /^<cookie\s+pagenumber="(\d+)"(?:\s+istracking="(?:True|False)")?\s*\/>$/.exec(raw);
  if (numberOnly) return { pageNumber: Number(numberOnly[1]) };
  if (!outer) return null;
  // An empty cookie names only its page, as the cookie of a page that cannot be resumed by row is written (live
  // cov3-odata-query paging.emptyPagingCookieOnCollection); a token sent encoded once more stays malformed (live open22
  // row.028).
  if (!outer[2]) return encoded ? null : { pageNumber: Number(outer[1]) };
  const inner = decode(decode(outer[2]) ?? '');
  const head = inner && /<cookie\s+page="\d+"([^>]*)>/.exec(inner);
  // The id element is the last one: the $orderby column elements (see encodeSkipToken) come before it.
  const elements = head
    ? [
        ...inner.matchAll(
          /<([\w.-]+)\s+last(?:="([^"]*)"|null="1")\s+first(?:="([^"]*)"|null="1")(?:\s+lastempty="(1)")?/g,
        ),
      ]
    : [];
  const element = elements.at(-1);
  if (element?.[2] == null || element[3] == null) return null;
  const count = /countOfRecords="(\d+)"/.exec(head[1]);
  const parent = /parentEntityId="([\da-f-]+)"/i.exec(head[1]);
  const xmlText = (value) =>
    value.replace(/&(amp|lt|gt|quot);/g, (_, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"' })[name]);
  const id = (value) => lowerGuid(value.replace(/^\{|\}$/g, ''));
  return {
    pageNumber: Number(outer[1]),
    lastId: id(element[2]),
    firstId: id(element[3]),
    idColumn: element[1],
    // The order-column values by name ({ name: last }); keysetPage resumes after them and the id.
    ...(elements.length > 1
      ? {
          orderValues: Object.fromEntries(
            elements.slice(0, -1).map((item) => [item[1], item[4] ? { empty: true } : xmlText(item[2] ?? '')]),
          ),
        }
      : {}),
    ...(count ? { countOfRecords: Number(count[1]) } : {}),
    ...(parent ? { parentId: id(parent[1]) } : {}),
  };
}

/**
 * A $skiptoken query value as the service reads it: the query decoding is the only one, so the value must be the cookie
 * XML itself, as a nextLink carries it. A token percent-encoded once more is malformed on a collection, a navigation and a
 * keyed read, in a $batch part as well (live cov10-odata-query paging.doublyEncodedCookieOnCollection.*.twice).
 */
export function decodeQuerySkipToken(text) {
  return String(text ?? '')
    .trimStart()
    .startsWith('<')
    ? decodeSkipToken(text)
    : null;
}

/** Prefer annotation names as annotationMatcher reads them (a name like ErrorDetails* never gets here: annotationPatternProblem). */
const annotationPatterns = (prefer) => {
  const names = Array.isArray(prefer?.annotations) ? prefer.annotations : String(prefer?.annotations ?? '').split(',');
  return names
    .map((name) => name.trim())
    .filter(Boolean)
    .join(',');
};

/** The HelpLink annotation native sends for a Dataverse code. */
const cdsHelpLink = (code) =>
  `http://go.microsoft.com/fwlink/?LinkID=398563&error=Microsoft.Crm.CrmException%3a${code.slice(2)}&client=platform`;

const VALIDATION_PLUGIN = 'Microsoft.Crm.ObjectModel.TargetAttributeValidationPlugin';
const SERVICE_PLUGIN = 'Microsoft.Crm.ObjectModel.CustomBusinessEntityService';
// Native Api* details by code: [message name, plug-in that raised it]. Direct field validation can also supply them on update.
const API_ERRORS = {
  '0x80040217': ['ObjectDoesNotExist', SERVICE_PLUGIN],
  '0x80040239': ['InvalidDateTime', SERVICE_PLUGIN],
  '0x80040278': ['InvalidCharactersInField', SERVICE_PLUGIN],
  '0x80044331': ['StringLengthTooLong', VALIDATION_PLUGIN],
  '0x80044330': ['DecimalValueOutOfRange', VALIDATION_PLUGIN],
  '0x8004431a': ['PicklistValueOutOfRange', VALIDATION_PLUGIN],
  '0x8004432f': ['IntegerValueOutOfRange', VALIDATION_PLUGIN],
  // A sharepointdocument read with a regarding condition while the SharePoint integration is off (hosted session F7,
  // dv-reads documents-by-regarding, runs a and b).
  '0x80071017': ['SharePointS2SIsDisabled', 'Microsoft.Crm.ObjectModel.SharePointDocumentService'],
};
// A query the platform refuses while RetrieveMultiple runs: [message name, the message's own arguments]. The same codes
// raised while the request is still being read carry no annotation (details.unannotated).
const QUERY_ERRORS = {
  // A paging cookie that is no XML (live cov3-fetchxml combo.skiptoken-real-cookie with Prefer *).
  '0x80040201': ['InvalidXml'],
  '0x80044150': ['unManagedidssqlerror'],
  '0x8004034b': ['InvalidAttributeTypeForConditionOperator'],
  '0x80041108': ['QueryBuilderInvalid_Value'],
  '0x80041120': ['QueryBuilderInvalidConditionOperator'],
  '0x80041121': ['QueryBuilderInvalidJoinOperator'],
  // A paging cookie that does not fit the query (live cov-fetchxml cookie.without-page with Prefer *).
  '0x80041129': ['QueryBuilderPagingOrderBy'],
  '0x8004112f': [
    'QueryBuilderInvalidAggregateAttribute',
    /^Aggregate (.+) is not supported for attribute of type (\w+)\.$/,
  ],
  '0x80041130': ['QueryBuilderDuplicateAlias'],
  '0x80041134': ['QueryBuilderAliasRequiredForAggregateOrderBy'],
  '0x80047020': ['MissingHierarchicalRelationshipForOperator', /hierarchical operator, but the (\w+) entity/],
  '0x80048415': ['InvalidOperatorCode'],
  '0x80048d41': ['ParamNotValidDataType'],
  '0x80097526': ['InsightsStoreLinkEntityNotAllowed'],
  '0x80097528': ['InsightsStoreDatabaseNotProvisioned'],
};
// Tables whose Retrieve and RetrieveMultiple a platform service plug-in answers instead of CustomBusinessEntityService
// (hosted session F7, dv-reads documents-by-id: 404 0x80040217 raised by SharePointDocumentService; live cov9-writes/
// 1797673579065 writes.r9-attachment-create-with-body.blocked.read: ActivityMimeAttachmentService; live cov13-writes/
// 1797727726543 writes.r13-appointment-create-derived-columns.no-times.read: AppointmentService).
const TABLE_SERVICE_PLUGINS = {
  sharepointdocument: 'Microsoft.Crm.ObjectModel.SharePointDocumentService',
  activitymimeattachment: 'Microsoft.Crm.ObjectModel.ActivityMimeAttachmentService',
  appointment: 'Microsoft.Crm.Common.ObjectModel.AppointmentService',
};
const FILE_STORE_PLUGIN = 'Microsoft.Crm.ObjectModel.FileStoreService';
const ERROR_NAMESPACE = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';
// Stable generated step ids, so no real organization's step ids are reproduced.
const validationStep = (method) =>
  uuidV5(ERROR_NAMESPACE, `${VALIDATION_PLUGIN}:${method === 'PATCH' ? 'Update' : 'Create'}`);
// Each table registers its own "ObjectModel Implementation" steps: one for Retrieve, one for Update and two for Create. The second
// Create step reports an invalid character, the first every other value error.
const SERVICE_MESSAGES = { GET: 'Retrieve', QUERY: 'RetrieveMultiple', PATCH: 'Update', PUT: 'Update' };
const serviceStep = (table, method, code) => {
  const message = SERVICE_MESSAGES[method] ?? 'Create';
  const second = message === 'Create' && code === '0x80040278' ? ':2' : '';
  return uuidV5(ERROR_NAMESPACE, `${table ?? ''}:${message}${second}`);
};
// A metadata service registers one step per message it answers (live open42 miss.*.annotated).
const faultStep = ({ service, serviceMessage }, table, method, code) =>
  serviceMessage ? uuidV5(ERROR_NAMESPACE, `${service}:${serviceMessage}`) : serviceStep(table, method, code);
const EMPTY_STEP = '00000000-0000-0000-0000-000000000000';
const NOT_FOUND_WORDING = /^([a-z_][a-z0-9_]*) With Id = (.+) Does Not Exist$/;

// The Api* details of a message no processor takes.
function pipelineRefusalDetails(named, { status, requestId, details }) {
  named('ApiExceptionSourceKey', 'Api/PrePipeline');
  named('ApiStepKey', EMPTY_STEP);
  named('ApiDepthKey', '0');
  named('ApiActivityIdKey', requestId);
  named('ApiPluginSolutionNameKey', 'System');
  named('ApiStepSolutionNameKey', 'System');
  named('ApiExceptionCategory', 'ClientError');
  named('ApiExceptionMessageName', details.pipelineRefusal);
  named('ApiExceptionHttpStatusCode', String(status));
}

// The Api* details of a fault a platform plug-in raised: its plug-in and step, and the arguments of its message.
function pluginFaultDetails(
  named,
  { api, query, validation, code, message, status, method, logical, requestId, details },
) {
  // A missing row names its table in the message only.
  const table = logical ?? /^Entity '([a-z_][a-z0-9_]*)' With Id = /i.exec(message)?.[1]?.toLowerCase();
  // The store of file columns answers for a column without a file (live open27 annotated.032).
  const fileStore =
    code === '0x80040217' && message?.startsWith('No file attachment found for attribute: ') ? FILE_STORE_PLUGIN : null;
  // details.serviceMethod: the message whose step raised it, when another than the request's own.
  const serviceMethod = details.serviceMethod ?? (query ? 'QUERY' : method);
  const step = validation ? validationStep('POST') : faultStep(details, fileStore ?? table, serviceMethod, code);
  const plugin =
    api[1] === SERVICE_PLUGIN ? (details.service ?? fileStore ?? TABLE_SERVICE_PLUGINS[table] ?? api[1]) : api[1];
  named('ApiExceptionSourceKey', `Plugin/${plugin}`);
  named('ApiStepKey', step);
  named('ApiDepthKey', String(details.depth ?? 1));
  named('ApiActivityIdKey', requestId);
  named('ApiPluginSolutionNameKey', 'System');
  named('ApiStepSolutionNameKey', 'System');
  named('ApiExceptionCategory', api[0] === 'UnExpected' || status >= 500 ? 'SystemFailure' : 'ClientError');
  named('ApiExceptionMessageName', api[0]);
  named('ApiExceptionHttpStatusCode', api[0] === 'UnExpected' ? '500' : String(status));
  for (const [index, argument] of (query?.[1]?.exec(message)?.slice(1) ?? []).entries()) named(String(index), argument);
}

/** The ErrorDetails of a Retrieve that finds no row, for the plug-in that made the call at the depth before `depth`. */
export function missingRowDetails({ message, depth, requestId }) {
  const [code, method, out] = ['0x80040217', 'GET', {}];
  pluginFaultDetails(
    (name, value) => {
      out[name] = value;
    },
    { api: API_ERRORS[code], code, message, status: INNER_STATUS[code], method, requestId, details: { depth } },
  );
  return out;
}

/** A platform error's annotations: Api* details, HelpLink, TraceText (validation only), InnerError.Message. */
function platformAnnotations({ code, message, status, method, logical, requestId, details = {} }) {
  // details.platformName: the query failed in the platform with a code that other phases answer without these details.
  const query = method === 'GET' && (details.platformName ? [details.platformName] : QUERY_ERRORS[code]);
  const api = query ? [query[0], SERVICE_PLUGIN] : API_ERRORS[code];
  const out = {};
  const named = (name, value) => {
    out[`Microsoft.PowerApps.CDS.ErrorDetails.${name}`] = value;
  };
  // No processor takes the message: refused before the pipeline starts (live open30 call.021).
  if (details.pipelineRefusal) pipelineRefusalDetails(named, { status, requestId, details });
  const validation = api?.[1] === VALIDATION_PLUGIN;
  const invalidCharacter = code === '0x80040278' && (method === 'PATCH' || method === 'PUT') && !details.beforeSteps;
  if (api && (method === 'POST' || method === 'GET' || invalidCharacter))
    pluginFaultDetails(named, { api, query, validation, code, message, status, method, logical, requestId, details });
  for (const [index, argument] of (details.messageArguments ?? []).entries()) named(String(index), argument);
  out['Microsoft.PowerApps.CDS.HelpLink'] = cdsHelpLink(code);
  if (validation) {
    const step = validationStep(method);
    out['Microsoft.PowerApps.CDS.TraceText'] =
      `\r\n[Microsoft.Crm.ObjectModel: ${VALIDATION_PLUGIN}]\r\n[${step}: TargetAttributeValidationPlugin]\r\n\r\n`;
  }
  out['Microsoft.PowerApps.CDS.InnerError.Message'] = message;
  return out;
}

/**
 * The CDS error annotations the Prefer header asks for, each matched by its own name. Native differs by error origin:
 * details.cdsAnnotations (plug-in faults) replaces the set; a reader, URL, route or query option error carries none; any other error is a platform error.
 */
function cdsErrorAnnotations(prefer, { code, status, method, logical, requestId, message, details }) {
  const matches = annotationMatcher(annotationPatterns(prefer));
  const noAnnotations = !code || code === '0x80048d19' || code === '0x80060888' || details.route || details.unannotated;
  const all = {
    ...(details.cdsAnnotations ??
      (noAnnotations ? {} : platformAnnotations({ code, message, status, method, logical, requestId, details }))),
  };
  if (details.bulkApiErrorDetails)
    all['Microsoft.PowerApps.CDS.ErrorDetails.Plugin.BulkApiErrorDetails'] = JSON.stringify(
      details.bulkApiErrorDetails,
    );
  return Object.fromEntries(
    Object.entries(all)
      .filter(([name]) => matches(name))
      .map(([name, value]) => [`@${name}`, value]),
  );
}

/** Store error -> { status, body, headers }. Dataverse innerCode wins, then the store code, then the status. */
export function dataverseError(
  error,
  {
    prefer,
    logical,
    requestId,
    origin,
    authorityOrigin = origin,
    tenantId,
    id,
    method,
    errorStacks,
    errorTemplates,
    attributeErrorContext,
  } = {},
) {
  const details = error?.details ?? {};
  if (error?.code === 'Unauthorized')
    return unauthorizedDataverseError(details, requestId, { origin, authorityOrigin, tenantId });
  if (details.routing)
    return {
      status: error.status ?? 400,
      unmetered: true,
      headers: {
        ...baseHeaders(requestId),
        'OData-Version': undefined,
        'x-ms-dop-hint': undefined,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: routingErrorBody(error),
    };
  // A duplicate of an entity (alternate) key carries its own Dataverse code and message whatever the inner code says.
  const keyViolation = error?.code === 'DuplicateRecord' && details.keyName != null && details.columns != null;
  const [status, code] = keyViolation ? [412, '0x80060892'] : resolveError(error);
  const initialMessage = dataverseReaderMessage(error) ?? error?.message ?? 'An unexpected error occurred.';
  const recordId = id ?? details.id;
  let formatted = dataverseErrorMessage(initialMessage, details, { status, code, keyViolation, logical, recordId });
  if (
    error?.code === 'InvalidFetchXml' &&
    code === '0x80041103' &&
    attributeErrorContext?.entity === details.entity &&
    details.attribute
  ) {
    const { organizationIndex, metadataId, entity } = attributeErrorContext;
    formatted += `orgIndex: ${organizationIndex}, id: ${metadataId}, logicalName: ${entity}`;
  }
  const message =
    code === '0x80048d19' || code === '0x80044354'
      ? appendObservedDataverseErrorTemplate(formatted, {
          mode: errorStacks,
          templates: errorTemplates,
          method,
          target: details.dataverseReaderTarget ?? 'record',
          reader: details.dataverseReader,
        })
      : formatted;
  // code and message come first, then the annotations; orderAnnotations must leave this object alone.
  const body = {
    error: {
      code,
      message,
      ...cdsErrorAnnotations(prefer, { code, status, method, logical, requestId, message, details }),
    },
  };
  Object.defineProperty(body.error, KEEP_ORDER, { value: true });
  const headers = dataverseErrorHeaders(details, { code, status, requestId, message });
  // An answer that fails while it is written has lost its service-protection headers.
  const unmetered = details.unmetered ?? STAGES[errorStage(details, code)].unmetered;
  if (unmetered) headers['x-ms-dop-hint'] = undefined;
  return { status, body, headers, ...(unmetered ? { unmetered: true } : {}) };
}

function unauthorizedDataverseError(details, requestId, { origin, authorityOrigin, tenantId }) {
  // Every bearer refusal is the front end's, before the service: no OData headers, an empty text/html page, the reason it
  // names and a challenge without error parameters whatever the token (live gaps errors.no-token, cov2-cross auth-*). The
  // authority is this simulator's own, so authorization_uri names it where the service names login.microsoftonline.com.
  const errorReason =
    details.errorReason ?? (details.reason === 'missing' ? 'Authorization header is missing.' : undefined);
  return {
    status: 401,
    body: null,
    headers: {
      ...baseHeaders(requestId),
      ...(errorReason ? { '401_Error_Reason': errorReason } : {}),
      ...(details.reason === 'missing' || details.reason === 'invalid_token'
        ? {
            'NativeWebSession-Version': '2',
            'Content-Type': 'text/html; charset=utf-8',
            'OData-Version': null,
            'x-ms-dop-hint': null,
            'cache-control': null,
            expires: null,
          }
        : {}),
      ...(details.challenge ? { 'x-content-type-options': 'nosniff' } : {}),
      'WWW-Authenticate':
        details.challenge ??
        `Bearer authorization_uri=${authorityOrigin}/${tenantId}/oauth2/authorize, resource_id=${origin}/`,
    },
  };
}

function dataverseErrorMessage(message, details, { status, code, keyViolation, logical, recordId }) {
  // A 500 that names its Dataverse code (innerCode, for example 0x0) keeps its message; an internal exception does not.
  if (status === 500 && typeof details.innerCode !== 'string') return 'An unexpected error occurred.';
  if (keyViolation) {
    const columns = [details.columns].flat().join(', ');
    return `Entity Key ${details.keyName} violated. A record with the same value for ${columns} already exists. A duplicate record cannot be created. Select one or more unique values and try again.`;
  }
  if (code === '0x80040217' && logical && recordId != null)
    return `Entity '${logical}' With Id = ${recordId} Does Not Exist`;
  if (code === '0x80040217') return message.replace(NOT_FOUND_WORDING, "Entity '$1' With Id = $2 Does Not Exist");
  if (code === '0x80040239' && (details.failedDateConversion || details.dateTimeBelowMinimum))
    return `DateTime is less than minumum value supported by CrmDateTime. Actual value: ${details.dateTimeActual ?? '01/01/0001 00:00:00'}, Minimum value supported: 01/01/1753 00:00:00`;
  if (code === '0x8006088a' && details.segment) return `Resource not found for the segment '${details.segment}'.`;
  return message;
}

function routedErrorDetails(given, status, message) {
  if (status === 405 && message?.startsWith('The requested resource does not support http method '))
    return { ...given, route: true };
  if (/^Resource not found for the segment '.*'$/s.test(message)) return { repeatRequestId: true, ...given };
  return given;
}

// The stage that refuses a request decides the headers of its answer (every error of the 131 recorded dec17 plans: 22,002 of
// the 22,005 with nosniff repeat REQ_ID, and every error envelope carries the service-protection headers except those that
// fail while written, live open23 expand.036, open29 full.030, cov-writes writes.method-patch-file-value):
// - route: the URI, the verb or a request header is refused before the service reads anything: one REQ_ID, no nosniff;
// - reader: the OData reader refuses the payload or a JSON literal, or the writer the shape of the rows: REQ_ID twice, no
//   nosniff (0x80048d19 and details.stage 'reader');
// - writer: the answer fails while it is written: one REQ_ID, no nosniff, no service-protection headers;
// - engine: the service itself, and every platform code 0x8004xxxx but the reader's 0x80048d19: REQ_ID twice and nosniff.
// details.nosniff, repeatRequestId and unmetered still override one answer.
const STAGES = {
  route: { nosniff: false, repeatRequestId: false, unmetered: false },
  reader: { nosniff: false, repeatRequestId: true, unmetered: false },
  writer: { nosniff: false, repeatRequestId: false, unmetered: true },
  engine: { nosniff: true, repeatRequestId: true, unmetered: false },
};
const PLATFORM_CODE = /^0x8004(?!8d19$)[0-9a-f]{4}$/i;
function errorStage(details, code) {
  if (STAGES[details.stage]) return details.stage;
  if (PLATFORM_CODE.test(code ?? '')) return 'engine';
  if (details.route) return 'route';
  return code === '0x80048d19' ? 'reader' : 'engine';
}

function dataverseErrorHeaders(given, { code, status, requestId, message }) {
  const headers = { ...baseHeaders(requestId), 'Content-Type': given.contentType ?? JSON_CONTENT_TYPE };
  // A resource that takes no such method is refused by routing; a segment the service does not know repeats REQ_ID only
  // (live open27 raw, throughLookup, table, rowBound).
  const details = routedErrorDetails(given, status, message);
  const stage = STAGES[errorStage(details, code)];
  if (details.nosniff ?? stage.nosniff) headers['x-content-type-options'] = 'nosniff';
  if (requestId != null && (details.repeatRequestId ?? stage.repeatRequestId)) headers.REQ_ID = [requestId, requestId];
  if (status === 429) headers['Retry-After'] = String(details.retryAfter ?? 300);
  // A keyed 405 names the methods its resource answers; the default Allow list is the collection one.
  if (details.allow) headers.Allow = details.allow;
  return headers;
}

function resolveError(error) {
  // The PluginHttpStatusCode a plug-in names decides the status and the code (plugin-fault.mjs).
  if (error?.details?.apiAnswer) return [error.details.apiAnswer.status, error.details.apiAnswer.code];
  const inner = String(error?.details?.innerCode ?? '').toLowerCase();
  // details.httpStatus: the status a handler's code answers with when the inner code's default status differs (0x80060888 is 400 by default, 405 for a Prefer maxpagesize).
  if (Number.isInteger(error?.details?.httpStatus) && typeof error?.details?.innerCode === 'string')
    return [error.details.httpStatus, inner];
  if (Object.hasOwn(INNER_STATUS, inner)) return [INNER_STATUS[inner], inner];
  // A handler that names its own Dataverse code (including "0x0" and the empty code) keeps it with its status.
  if (typeof error?.details?.innerCode === 'string' && Number.isInteger(error?.status)) return [error.status, inner];
  if (Object.hasOwn(CODE_MAP, error?.code)) return CODE_MAP[error.code];
  const status = Number.isInteger(error?.status) ? error.status : 500;
  return [status, status === 400 ? '0x80060888' : '0x80040216'];
}

// The x-ms-ratelimit-* headers are not set here: the service-protection limiter supplies them for authenticated responses
// (dataverse-api.mjs serve) and omits them when its limits are disabled.
// Dataverse is documented to send them with authenticated responses only, so an unauthenticated 401 carries none.
export function baseHeaders(requestId) {
  return {
    'OData-Version': '4.0',
    'x-ms-service-request-id': requestId,
    REQ_ID: requestId,
    'x-ms-dop-hint': '4',
    'cache-control': 'no-cache',
    // Native sends these on every response; the service document and $metadata override expires to omit it.
    expires: '-1',
    // The default Allow list (the record and collection one); native lists a resource's own methods on some 405s, not modelled.
    Allow: 'OPTIONS,GET,HEAD,POST',
    Public: 'OPTIONS,GET,HEAD,POST',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  };
}

/** The keys of one object, and the annotations of each: a wide row looks both up for every column. */
function keyIndex(keys) {
  const annotations = new Map();
  for (const key of keys) {
    // Under full metadata a link, which is an annotation itself, can have annotations too.
    for (let at = key.indexOf('@'); at >= 0; at = key.indexOf('@', at + 1)) {
      const base = key.slice(0, at);
      if (annotations.has(base)) annotations.get(base).push(key);
      else annotations.set(base, [key]);
    }
  }
  return { held: new Set(keys), annotationsOf: (key) => annotations.get(key) ?? [] };
}

/** Place annotations before their property except for a collection's trailing next link. */
export function orderAnnotations(object, omitMetadata = false) {
  if (Array.isArray(object)) return object.map((item) => orderAnnotations(item, omitMetadata));
  if (!object || typeof object !== 'object' || object[KEEP_ORDER]) return object;
  const keys = Object.keys(object);
  const { held, annotationsOf } = keyIndex(keys);
  const out = {};
  const seen = new Set();
  const emit = (key) => {
    if (!held.has(key) || seen.has(key)) return;
    seen.add(key);
    if (
      omitMetadata &&
      (key === '@odata.context' || key === '@odata.etag' || key.endsWith('@odata.type') || key === '@odata.editLink')
    )
      return;
    out[key] = orderAnnotations(object[key], omitMetadata);
  };
  HEAD_ANNOTATIONS.forEach(emit);
  const isOperation = (key) => key.startsWith('#Microsoft.Dynamics.CRM.');
  const operations = keys.filter(isOperation);
  // A row under full metadata has its columns, its links, what it expands and then its operations.
  const linked = held.has('@odata.editLink');
  if (!linked) operations.forEach(emit);
  emit('@odata.count');
  keys.filter((key) => key.startsWith('@') && key !== NEXT_LINK).forEach(emit);
  const expanded = new Set(linked ? keys.filter((key) => held.has(`${key}@odata.navigationLink`)) : []);
  const names = keys.filter((item) => !item.includes('@') && !isOperation(item) && !expanded.has(item));
  const links = keys.filter(
    (key) => linked && /@odata\.(?:association|navigation)Link$/.test(key) && !expanded.has(key.split('@')[0]),
  );
  for (const key of [...names, ...links, ...expanded]) {
    const next = `${key}@odata.nextLink`;
    annotationsOf(key)
      .filter((item) => item !== next)
      .forEach(emit);
    emit(key);
    emit(next);
  }
  keys.filter((key) => !seen.has(key) && key !== NEXT_LINK && !isOperation(key)).forEach(emit);
  operations.forEach(emit);
  emit(NEXT_LINK);
  return out;
}
