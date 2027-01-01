// The typed reader behind every Dataverse Web API write: a record, the items of a bulk message, one property, a $ref link
// and the parameters of an action. It reads the whole body before anything is applied, so a value that does not convert wins
// over an unknown property, and both win over every check of the store. Messages, their order and the positions that carry
// their own stack come from recorded native answers.
import { DataError } from './data-error.mjs';
import {
  UnreadableBody,
  ODataJsonError,
  multipleRoots,
  nodeName,
  nodeValue,
  readODataJson,
  rewriteDataverseBody,
} from './dataverse-json-reader.mjs';
import {
  ConversionFault,
  MINIMUM_INSTANT,
  base64Fault,
  convertScalar,
  numberType,
  scalarText,
} from './dataverse-primitive-reader.mjs';

const PREFIX = 'Error identified in Payload provided by the user for Entity :';
const LINK =
  ', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : ';
const ODATA = 'Microsoft.OData.ODataException: ';
const NAMESPACE = 'Microsoft.Dynamics.CRM.';
const BASE_TYPE = 'crmbaseentity';
const EDM_TYPES = new Set(
  'String,Int16,Int32,Int64,Decimal,Double,Single,Boolean,Byte,SByte,Date,DateTimeOffset,Duration,Guid,Binary,Stream,TimeOfDay'.split(
    ',',
  ),
);
// Annotations whose value is a URL or a tag: anything but text is refused.
const TEXT_TERMS = new Set(['odata.id', 'odata.editLink', 'odata.etag', 'odata.readLink', 'odata.mediaEditLink']);

/**
 * The entity set a reader message names: the one a POST addresses as a set, nothing for a row, a $ref, a function or a
 * set reached through a navigation (live open26 refusedChild.*).
 */
export const payloadEntitySet = (method, route) =>
  method === 'POST' && route?.key == null && route?.set && route.kind !== 'ref' && !route.navigation ? route.set : '';

/** The refusal of a payload. `position` and `reason` select an observed stack (dataverse-error-templates.mjs). */
export function payloadFault(detail, { set = '', position, reason, ...headers }) {
  return new DataError(`${PREFIX}'${set}'${LINK}${detail}`, 400, 'InvalidRequest', {
    innerCode: '0x80048d19',
    dataverseReader: { position, reason },
    ...headers,
  });
}
const plainFault = (message, innerCode, status = 400) =>
  new DataError(message, status, 'InvalidRequest', { innerCode, ...(status === 400 ? {} : { httpStatus: status }) });

// The service reads a body as UTF-8 first and, under a declared ISO-8859-1, reads the UTF-8 of that text again as Latin-1:
// a Latin-1 "é" becomes U+FFFD and then "ï¿½" (live cov3-cross request-body-latin1-charset.after; without a charset it stays
// U+FFFD, request-body-latin1-no-charset.after). Other names are read as UTF-8.
const LATIN1 = /charset\s*=\s*"?iso-8859-1"?\s*(?:;|$)/i;
const declaredText = (bytes, contentType) => {
  const text = bytes.toString('utf8');
  return LATIN1.test(contentType ?? '') ? Buffer.from(text, 'utf8').toString('latin1') : text;
};

/** The body as the OData reader receives it: { root, trailing }. `area` names the kind of route in a fault's position. */
export function readDataverseBody(bytes, contentType, { set, area }) {
  const fault = (detail, reason) => payloadFault(detail, { set, position: area, reason });
  // A body declared as UTF-16 is decoded as such, so the UTF-8 text a client sends under that name is never recognized.
  if (/charset\s*=\s*"?utf-16/i.test(contentType ?? ''))
    throw fault(`${ODATA}Invalid JSON. A token was not recognized in the JSON content.`, 'json-token');
  try {
    return readODataJson(rewriteDataverseBody(declaredText(bytes, contentType)));
  } catch (error) {
    if (error instanceof UnreadableBody)
      throw fault('System.ArgumentException: Stream was not readable.', 'unreadable');
    if (error instanceof ODataJsonError) throw fault(ODATA + error.message, error.reason);
    throw error;
  }
}

// The service lists its media types by class name and cuts the list at 1,024 characters.
const MEDIA_TYPES = 'Microsoft.OData.ODataMediaType, '.repeat(33).slice(0, 1021) + '...';
/** The reader's refusal of a media type that matches none it writes, as the service words it. */
export const unmatchedMediaMessage = (type) =>
  `A supported MIME type could not be found that matches the content type of the response. None of the supported type(s) '${MEDIA_TYPES}' matches the content type '${type}'.`;
/** Refuses a body whose media type the service does not read. A property accepts text/json, a record does not. */
export function assertPayloadMediaType(method, contentType, { set, area, name = '' }) {
  const type = String(contentType ?? '')
    .split(';')[0]
    .trim();
  const media = type.toLowerCase();
  if (media === 'application/json') return;
  const fault = (detail, reason) => payloadFault(detail, { set, position: area, reason });
  const contentFault = (detail, reason) =>
    fault(`Microsoft.OData.ODataContentTypeException: ${detail}`, `media-${reason}`);
  if (type && !type.includes('/')) throw contentFault(`The MIME type '${type}' is invalid or unspecified.`, 'invalid');
  if (method === 'POST')
    throw new DataError('POST request requires Content-Type application/json.', 415, 'UnsupportedMediaType', {
      httpStatus: 415,
      innerCode: '0x80060888',
      repeatRequestId: false,
      nosniff: false,
    });
  if (media === 'text/json') {
    if (area === 'property') return;
    throw fault(
      `Newtonsoft.Json.JsonSerializationException: Unable to find a default constructor to use for type Microsoft.AspNet.OData.EdmEntityObject. Path '${name}', line 1, position ${name.length + 4}.`,
      'media-text-json',
    );
  }
  if (media === 'application/x-www-form-urlencoded') {
    if (area === 'property') throw plainFault('Incorrect type of attribute value System.Object', '0x80040203');
    throw fault('System.MissingMethodException: No parameterless constructor defined for this object.', 'media-form');
  }
  if (media.includes('*'))
    throw contentFault(
      `The wildcard '*' was detected in the value '${type}' of the content type header. The value of the content type header cannot contain wildcards.`,
      'wildcard',
    );
  if (media === 'application/octet-stream') throw contentFault(unmatchedMediaMessage(type), 'unsupported');
  throw new DataError(
    `The request entity's media type '${type || 'text/plain'}' is not supported for this resource.`,
    415,
    'UnsupportedMediaType',
    { httpStatus: 415, innerCode: '', repeatRequestId: false, nosniff: false },
  );
}

const ODATA_PROPERTY_ANNOTATION = /^([^@]+)@odata\./;
const LEADING = ['@odata.context', '@odata.removed', '@odata.type', '@odata.id', '@odata.etag'];
/**
 * The properties in the order the service reads them: what identifies the resource first, and an @odata annotation of a
 * property right before it.
 */
function readingOrder(properties) {
  const seen = new Set();
  const late = properties.some(([name], index) => {
    const owner = ODATA_PROPERTY_ANNOTATION.exec(name)?.[1];
    seen.add(name);
    return (owner !== undefined && seen.has(owner)) || (index > 0 && LEADING.includes(name));
  });
  if (!late) return properties;
  const leading = LEADING.flatMap((term) => properties.filter(([name]) => name === term));
  return [...leading, ...grouped(properties.filter(([name]) => !LEADING.includes(name)))];
}
function grouped(properties) {
  const groups = Map.groupBy(properties, ([name]) => ODATA_PROPERTY_ANNOTATION.exec(name)?.[1] ?? name);
  const late = ([name]) => !ODATA_PROPERTY_ANNOTATION.test(name);
  return [...groups.values()].flatMap((group) => group.toSorted((a, b) => late(a) - late(b)));
}
// The annotations the reader knows but a resource does not take.
const FOREIGN_TERMS = new Set(
  ['count', 'navigationLink', 'associationLink', 'bind', 'nextLink', 'deltaLink'].map((name) => `odata.${name}`),
);
// The annotations a parameter body knows, and so refuses; any other one is left out of the call.
const PARAMETER_TERMS = new Set([
  ...FOREIGN_TERMS,
  ...[
    'type',
    'id',
    'etag',
    'editLink',
    'readLink',
    'mediaEditLink',
    'mediaReadLink',
    'mediaContentType',
    'mediaEtag',
  ].map((name) => `odata.${name}`),
]);

/** A collection navigation takes records to create with a new row; it is not a column, so any other value is refused. */
export function assertRelatedRecords(mapping, name, relationship, value, { update = false } = {}) {
  if (relationship?.many !== true || Object.hasOwn(mapping.fields ?? {}, name)) return;
  const record = (item) => item !== null && typeof item === 'object' && !Array.isArray(item);
  if (!update && Array.isArray(value) && value.every(record)) return;
  throw new DataError(
    update
      ? 'Deep update of navigation properties is not allowed.'
      : `The collection-valued navigation property ${name} requires an array of records.`,
    400,
    'InvalidRequest',
    update ? { innerCode: '0x80060888' } : undefined,
  );
}

/** The reader's refusal of a plain value where a related record or a structure belongs. */
export const navigationValueMessage = (name) =>
  `A 'PrimitiveValue' node with non-null value was found when trying to read the value of the property '${name}'; however, a 'StartArray' node, a 'StartObject' node, or a 'PrimitiveValue' node with null value was expected.`;

const inside = (position, part) => (position === 'record' ? part : `${position}.${part}`);

/**
 * Reads typed bodies against a model:
 *   tableOf(logical) -> mapping | null, navigation(mapping, name) -> { many, mapping } | undefined,
 *   column(mapping, name) -> EDM name | null (declared, its type is not read here) | undefined (not declared),
 *   bindable(mapping, name) -> whether a lookup without a navigation binds on this name,
 *   lookup(mapping, name) -> whether the column is a lookup: its EDM property is _<name>_value, so a bind on its own
 *   name is undeclared (live cov10-writes/1797692952815 writes.r10-polymorphic-bind-without-suffix and its .task).
 */
class PayloadReader {
  constructor(model, { set, ieee754Compatible = false, now } = {}) {
    this.model = model;
    this.set = set;
    this.conversion = { ieee754Compatible, now };
    this.pending = [];
  }
  fault(detail, position, reason, headers) {
    return payloadFault(detail, { set: this.set, position, reason, ...headers });
  }
  fail(detail, position, reason) {
    return this.fault(ODATA + detail, position, reason);
  }

  scalar(node, type, property, position) {
    if (node.type === 'array' || node.type === 'object') {
      const where = node.type === 'object' ? ` for property named '${property}'` : '';
      throw this.fail(
        `An unexpected '${nodeName(node)}' node was found${where} when reading from the JSON reader. A 'PrimitiveValue' node was expected.`,
        position,
        `value-${nodeName(node)}`,
      );
    }
    try {
      return convertScalar(node, type, this.conversion);
    } catch (error) {
      if (error instanceof ConversionFault) throw this.fault(error.message, position, error.reason);
      throw error;
    }
  }

  textAnnotation(node, term, position, reason) {
    if (node.type === 'string' || node.type === 'null') return;
    if (node.type === 'array' || node.type === 'object')
      throw this.fail(
        `An unexpected '${nodeName(node)}' node was found when reading from the JSON reader. A 'PrimitiveValue' node was expected.`,
        position,
        'annotation-node',
      );
    throw this.fail(
      `Cannot read the value '${scalarText(node)}' for the property '${term}' as a quoted JSON string value.`,
      position,
      reason,
    );
  }
  typeName(node, position, kind = 'type') {
    if (node.type === 'string') return node.value.replace(/^#/, '');
    if (node.type === 'null')
      throw this.fail(
        "The 'odata.type' instance annotation value '' is not a valid type name. The value of the 'odata.type' instance annotation must be a non-empty string.",
        position,
        `${kind}-empty`,
      );
    const shown = node.type === 'array' || node.type === 'object' ? '' : scalarText(node);
    throw this.fail(`Cannot read the value '${shown}' as a quoted JSON string value.`, position, `${kind}-text`);
  }

  // The table @odata.type names, wherever in the resource it stands; the expected one without the annotation.
  resourceType(node, expected, position, derived) {
    const name = this.typeName(node, position);
    if (name.startsWith('Collection(') && name.endsWith(')'))
      throw this.fail(
        `Incompatible type kinds were found. The type '${name}' was found to be of kind 'Collection' instead of the expected kind 'Entity'.`,
        position,
        'type-collection',
      );
    // The open type of the base: a record of any properties.
    if (derived && name === `${NAMESPACE}expando`) return { logicalName: 'expando', open: true };
    const table = name.startsWith(NAMESPACE) ? this.model.tableOf(name.slice(NAMESPACE.length)) : null;
    if (!table)
      throw this.fail(
        `A type named '${name}' could not be resolved by the model. When a model is available, each type name must resolve to a valid type.`,
        position,
        'type-unresolved',
      );
    if (derived || table.logicalName === expected.logicalName) return table;
    throw this.fail(
      `A resource with type '${name}' was found, but it is not assignable to the expected type '${NAMESPACE}${expected.logicalName}'. The type specified in the resource must be equal to either the expected type or a derived type.`,
      position,
      'type-incompatible',
    );
  }

  typeHint(full, type, position) {
    const name = full.replace(/^Edm\./, '');
    if (!EDM_TYPES.has(name))
      throw this.fail(
        `Incompatible type kinds were found. The type '${full}' was found to be of kind 'Complex' instead of the expected kind 'Primitive'.`,
        position,
        'hint-kind',
      );
    if (name !== type)
      throw this.fail(
        `A value was encountered that has a type name that is incompatible with the metadata. The value specified its type as 'Edm.${name}', but the type specified in the metadata is 'Edm.${type}'.`,
        position,
        'hint-type',
      );
  }

  annotated(name, position) {
    throw this.fail(
      `An undeclared property '${name}' which only has property annotations in the payload but no property value was found in the payload. In OData, only declared navigation properties and declared named streams can be represented as properties without values.`,
      position,
      'bind-undeclared',
    );
  }
  bind(table, name, node, position) {
    const navigation = this.model.navigation(table, name);
    if (!navigation) {
      if (this.model.bindable(table, name)) return this.textAnnotation(node, 'odata.bind', position, 'bind-text');
      if (this.model.column(table, name) !== undefined && !this.model.lookup(table, name))
        throw this.fail(
          "An ODataPrimitiveValue was instantiated with a value of type 'Microsoft.OData.ODataEntityReferenceLink'. ODataPrimitiveValue can only wrap values which can be represented as primitive EDM types.",
          position,
          'bind-column',
        );
      this.annotated(name, position);
    }
    if (node.type === 'array' && navigation.many) {
      // Recorded 2026-12-24, two runs, for every caller.
      if (!node.items.length)
        throw this.fail(
          "The value of 'odata.bind' property annotation is an empty array. The 'odata.bind' property annotation must have a non-empty array as its value.",
          position,
          'bind-empty',
        );
      for (const item of node.items) this.textAnnotation(item, 'odata.bind', position, 'bind-text');
      return;
    }
    this.textAnnotation(node, 'odata.bind', position, 'bind-text');
    if (navigation.many && node.type === 'string')
      throw this.fail(
        `The resource set reference navigation property '${name}' has a property annotation 'odata.bind' with a string value. Resource set reference navigation properties can only have a property annotation 'odata.bind' with an array value.`,
        position,
        'bind-collection',
      );
  }

  related(name, navigation, node, position) {
    const { many, mapping } = navigation;
    if (node.type === 'null' && !many) return null;
    if (node.type !== 'array' && node.type !== 'object' && node.type !== 'null')
      throw this.fail(navigationValueMessage(name), position, 'navigation-node');
    if (many !== (node.type === 'array'))
      throw this.fail(
        `A node of type '${nodeName(node)}' was read from the JSON reader when trying to read the contents of the property '${name}'; however, ${many ? "a 'StartArray' node" : "a 'StartObject' node or 'PrimitiveValue' node with null value"} was expected.`,
        position,
        'navigation-node',
      );
    if (!mapping) return nodeValue(node);
    if (!many) return this.resource(node, mapping, inside(position, 'single'));
    return node.items.map((item, index) => {
      this.assertItem(item, 'ODataNestedResourceInfoWrapper', position, 'nested');
      return this.resource(item, mapping, inside(position, index ? 'child-next' : 'child-first'));
    });
  }
  /** A value where a row or a structure belongs is read as a link to one. */
  link(node) {
    return plainFault(
      `URL was not parsed due to an ODataUnrecognizedPathException. Resource not found for the segment '${scalarText(node)}' provided in the URL.`,
      '0x80060888',
    );
  }
  assertItem(item, wrapper, position, reason) {
    if (item.type === 'object') return;
    if (item.type === 'array')
      throw this.fault(
        `System.InvalidCastException: Unable to cast object of type 'Microsoft.AspNet.OData.Formatter.Deserialization.ODataResourceSetWrapper' to type 'Microsoft.AspNet.OData.Formatter.Deserialization.${wrapper}'.`,
        position,
        `${reason}-array`,
      );
    throw this.fail(
      "A node of type 'PrimitiveValue' was read from the JSON reader when trying to read the resources of a resource set. A 'StartObject' or 'EndArray' node was expected.",
      position,
      `${reason}-item`,
    );
  }

  /** Reads one resource and returns its converted values. `untyped` is the table of an item that names no type. */
  resource(node, expected, position, { derived = false, untyped = null } = {}) {
    const properties = readingOrder(node.properties);
    const typeNode = properties.findLast(([name]) => name === '@odata.type')?.[1];
    const table = typeNode ? this.resourceType(typeNode, expected, position, derived) : (untyped ?? expected);
    const body = {};
    const unknown = [];
    // The faults of a resource's own names come after every value of the body, in the order the resources are read.
    this.pending.push({ table, unknown, position });
    const names = new Set(properties.map(([name]) => name));
    const context = {
      table,
      position,
      typed: table !== untyped && !table.open,
      hints: new Map(),
      seen: new Set(),
      names,
      unknown,
    };
    for (const [name, value] of properties) body[name] = this.member(name, value, context);
    return body;
  }
  member(name, value, context) {
    const { table, position, typed, hints, seen, unknown } = context;
    const mark = name.indexOf('@');
    if (mark >= 0 && (mark === 0 || mark < name.length - 1)) {
      this.annotation(name.slice(0, mark), name.slice(mark + 1), value, context);
      return nodeValue(value);
    }
    seen.add(name);
    const navigation = typed ? this.model.navigation(table, name) : undefined;
    if (navigation) return this.related(name, navigation, value, position);
    const type = typed ? this.model.column(table, name) : undefined;
    if (type === undefined) {
      this.undeclared(name, value, hints.get(name), position);
      if (!table.open) unknown.push([name, value]);
    }
    if (!type) return nodeValue(value);
    if (hints.has(name)) this.typeHint(hints.get(name), type, position);
    return this.scalar(value, type, name, position);
  }
  // A name its table does not declare is still read as the primitive type its own annotation states.
  undeclared(name, node, hint, position) {
    const type = hint?.replace(/^Edm\./, '');
    if (!EDM_TYPES.has(type)) return;
    if (node.type === 'array' || node.type === 'object') {
      const where = node.type === 'object' ? ` for property named '${name}'` : '';
      throw this.fail(
        `An unexpected '${nodeName(node)}' node was found${where} when reading from the JSON reader. A 'PrimitiveValue' node was expected.`,
        position,
        `undeclared-${nodeName(node)}`,
      );
    }
    try {
      convertScalar(node, type, this.conversion);
    } catch (error) {
      if (error instanceof ConversionFault) throw this.fault(error.message, position, `undeclared-${error.reason}`);
      throw error;
    }
  }
  annotation(property, term, value, { table, position, typed, hints, seen, names }) {
    if (!property) {
      if (FOREIGN_TERMS.has(term))
        throw this.fail(
          `The annotation '${term}' was found. This annotation is either not recognized or not expected at the current position.`,
          position,
          'annotation-name',
        );
      if (TEXT_TERMS.has(term)) this.textAnnotation(value, term, position, `text-${term.slice(6).toLowerCase()}`);
      return;
    }
    if (seen.has(property) && term.includes('.'))
      throw this.fail(
        `An annotation with name '${term}' for property '${property}' was detected after the property, or after an annotation for another property. In OData, annotations for a property must be in a single group and must appear before the property they annotate.`,
        position,
        'late-annotation',
      );
    if (term === 'odata.type') {
      hints.set(property, this.typeName(value, position, 'hint'));
      // Without its value an undeclared property is refused as one that only has annotations.
      if (!names.has(property) && !(typed && this.model.column(table, property) !== undefined))
        this.annotated(property, position);
    }
    if (term === 'odata.bind' && typed) this.bind(table, property, value, position);
  }

  /** Raises what reading left for later: the first property of a resource that its table does not declare. */
  apply() {
    const first = this.pending.find(({ unknown }) => unknown.length);
    if (!first) return;
    const [name, node] = first.unknown[0];
    const type = NAMESPACE + first.table.logicalName;
    const nested = node.type === 'array' || node.type === 'object';
    const cause = nested
      ? 'Invalid OData UntypedValue.'
      : `The property '${name}' does not exist on type '${type}'. Make sure to only use property names that are defined by the type.`;
    const untyped = first.table.logicalName === BASE_TYPE ? '-untyped' : '';
    throw this.fault(
      `Microsoft.Crm.CrmException: Invalid property '${name}' was found in entity '${type}'. ---> ${ODATA}${cause}`,
      first.position,
      (nested ? 'unknown-structure' : 'unknown-property') + untyped,
      // The names of a related record are applied by the entity engine, whose errors carry nosniff.
      /(?:^|\.)(?:single|child-\w+)$/.test(first.position) ? { nosniff: true } : {},
    );
  }

  assertRoot({ root }, area) {
    if (root?.type === 'object') return;
    throw this.fail(
      `An unexpected '${nodeName(root)}' node was found when reading from the JSON reader. A 'StartObject' node was expected.`,
      area,
      'root',
    );
  }
  finish({ trailing }, area) {
    if (!trailing) return;
    const error = multipleRoots();
    throw this.fail(error.message, area, error.reason);
  }

  /** The body of a record POST or PATCH. */
  record(payload, mapping) {
    this.assertRoot(payload, 'record');
    this.assertPropertyNames(payload.root, 'record');
    const body = this.resource(payload.root, mapping, 'record');
    this.finish(payload, 'record');
    this.apply();
    return body;
  }

  /** The Targets of a bulk message. An item without a type is read as the base type unless `typeOptional`. */
  bulk(payload, mapping, operation, { typeOptional = false } = {}) {
    if (!payload.root) return {};
    this.assertRoot(payload, 'operation');
    const body = {};
    const untyped = typeOptional ? null : { logicalName: BASE_TYPE };
    this.assertPropertyNames(payload.root, 'operation');
    for (const [name, node] of readingOrder(payload.root.properties)) {
      if (name !== 'Targets') {
        this.parameterName(name, operation, []);
        body[name] = nodeValue(node);
        continue;
      }
      if (node.type === 'object')
        throw this.fail(
          "A node of type 'StartObject' was read from the JSON reader when trying to read the start of the content of a resource set; however, a node of type 'StartArray' was expected.",
          'operation',
          'targets-node',
        );
      body.Targets = this.collection(node, (item, index) => {
        if (!['object', 'array', 'null'].includes(item.type)) throw this.link(item);
        // An item after the first is read once the one before it has ended, which the stack of a fault shows.
        this.assertItem(item, 'ODataNestedResourceInfoWrapper', 'operation', index ? 'targets-next' : 'targets');
        const position = `${operation}.${index ? 'next' : 'first'}`;
        this.assertTargetContext(item, position);
        return this.resource(item, mapping, position, { derived: true, untyped });
      });
      // The rows are built once their array has ended, before the next parameter is read.
      if (untyped) for (const row of body.Targets ?? []) this.assertTargetLink(row);
      this.apply();
    }
    this.finish(payload, 'operation');
    return body;
  }

  // A row that states a context and a link alone is read as a link, which has to be absolute.
  assertTargetContext(item, position) {
    const properties = readingOrder(item.properties ?? []);
    const [, link] = properties;
    if (properties.length !== 2 || properties[0][0] !== '@odata.context' || link[0] !== '@odata.id') return;
    if (link[1].type !== 'string' || /^[a-z][a-z\d+.-]*:/i.test(link[1].value)) return;
    throw this.fail(
      `A relative URI value '${link[1].value}' was specified in the payload, but the odata.context annotation is missing from the payload. The payload must only contain absolute URIs or the odata.context annotation must be on the payload.`,
      position,
      'link-context',
    );
  }
  // A row of the base type names its key by columns; a link is not one of them.
  assertTargetLink(row) {
    const link = row['@odata.id'];
    if (row['@odata.type'] !== undefined || link === undefined) return;
    if (link === null) throw plainFault(`Custom state is not set for entity type ${BASE_TYPE}.`, '0x80040216');
    if (!link)
      throw this.fault(
        'System.NullReferenceException: Object reference not set to an instance of an object.',
        'operation',
        'link-empty',
      );
    if (this.model.resolvesLink?.(link) === false)
      throw this.fault(
        `Microsoft.OData.UriParser.ODataUnrecognizedPathException: Resource not found for the segment '${link.split(/[(/?]/)[0]}'.`,
        'operation',
        'link-unresolved',
      );
    throw this.fault(
      'Microsoft.Crm.CrmException: edmProperty should be CrmEdmStructuralProperty.',
      'operation',
      'link-untyped',
    );
  }

  /** The parameters of an action: specs [{ name, type, collection, required }], type null when its values are not
   *  read here. */
  parameters(payload, operation, specs) {
    // A body that holds nothing names no parameter.
    if (!payload.root) return {};
    this.assertRoot(payload, 'operation');
    const body = {};
    this.assertPropertyNames(payload.root, 'operation');
    for (const [name, node] of readingOrder(payload.root.properties)) {
      const spec = this.parameterName(name, operation, specs);
      if (!name.includes('@')) body[name] = this.parameter(name, node, spec);
    }
    const missing = specs.filter(({ name, required }) => required && !Object.hasOwn(body, name));
    if (missing.length)
      throw this.fail(
        `One or more parameters of the operation '${operation}' are missing from the request payload. The missing parameters are: ${missing.map(({ name }) => name).join(',')}.`,
        'operation',
        'missing-parameter',
      );
    this.finish(payload, 'operation');
    return body;
  }
  // The names of the whole body are sorted into properties and annotations before the first value is read.
  assertPropertyNames(node, position) {
    for (const item of node.items ?? []) this.assertPropertyNames(item, position);
    for (const [name, value] of node.properties ?? []) {
      if (!name.includes('@') && name.includes('.'))
        throw this.fail(
          `An unexpected instance annotation name '${name}' was found when reading from the JSON reader, In OData, Instance annotation name must start with @.`,
          position,
          'dotted-name',
        );
      this.assertPropertyNames(value, position);
    }
  }
  parameter(name, node, spec) {
    if (spec?.structure && !spec.collection) return this.structure(node, spec);
    if (!spec?.type) return nodeValue(node);
    // An Int64 operation parameter takes a number with a fraction; the operation converts it (live cov2-writes
    // writes.blocks-download-zero-length.fraction read DownloadBlock Offset 1.5 as 2).
    if (!spec.collection && spec.type === 'Int64' && node.type === 'number' && /^-?\d+\.\d+$/.test(node.text))
      return Number(node.text);
    if (!spec.collection) return this.scalar(node, spec.type, name, 'parameter');
    if (node.type === 'object')
      throw this.fail(
        "A node of type 'StartObject' was read from the JSON reader when trying to read the items of a collection; however, a 'StartArray' node was expected.",
        'operation',
        'collection-node',
      );
    // A null item is read and left out of the list.
    return (
      this.collection(node, (item, index) =>
        this.scalar(item, spec.type, '', index ? 'element-next' : 'element-first'),
      )?.filter((item) => item !== null) ?? null
    );
  }
  /**
   * An entity or complex parameter: spec.structure is { table } or { name, members }, whose members are specs as well.
   * Its values are read first; the names its type does not declare are refused before the next parameter is read.
   */
  structure(node, { structure, required }) {
    const { table } = structure;
    if (node.type === 'null') {
      if (!table || !required) return null;
      throw this.fault(
        'System.ArgumentNullException: Value cannot be null.\r\nParameter name: item',
        'parameter',
        'null-entity',
      );
    }
    if (node.type === 'array') return null;
    if (node.type !== 'object') {
      if (table && node.type === 'string' && this.model?.resolvesLink?.(node.value)) return { '@odata.id': node.value };
      throw this.link(node);
    }
    const late = [];
    const value = table
      ? this.entity(node, table, 'entity')
      : this.complex(node, structure, 'complex', late, 'complex');
    this.apply();
    this.pending = [];
    for (const raise of late) raise();
    return value;
  }
  entity(node, logicalName, position) {
    const base = { logicalName: BASE_TYPE };
    const expected = logicalName === BASE_TYPE ? base : this.model?.tableOf(logicalName);
    if (!expected || !this.model) return nodeValue(node);
    const derived = expected === base;
    return this.resource(node, expected, position, { derived, untyped: derived ? base : null });
  }
  /**
   * A complex value. `position` is its path for the faults of the deserializer (`.single` and `.set` per level); `start` is
   * the reader state its properties are read in until a nested value has been read ('complex.after'), which is all the
   * stack of a reader fault shows (live open11 qe.value.null, qe.filter.number, qe.order.null; open4 GrantAccess.mask*).
   * A value with no property but annotations is null (live open10 qe.typeOnly, qe.baseEmpty).
   */
  complex(node, structure, position, late, start) {
    let { name: type, members } = structure;
    const { properties } = node;
    const typeNode = properties.findLast(([name]) => name === '@odata.type')?.[1];
    if (typeNode) {
      // A derived type the value names is read with its own members; any other named type is left unread.
      const named = typeNode.type === 'string' ? structure.derive?.(typeNode.value.replace(/^#/, '')) : undefined;
      if (!named) return nodeValue(node);
      // A derived type is read through one more resource frame (live open11 qe.unknownProperty, open10 qe.base).
      if (named.name !== type) position = `${position}.derived`;
      ({ name: type, members } = named);
    }
    const { body, own, inner } = this.complexProperties(properties, { type, members }, position, start);
    late.push(...own, ...inner);
    return Object.keys(body).some((name) => !name.includes('@')) || own.length || inner.length ? body : null;
  }
  /** The properties of a complex value: its `body`, and the faults of its `own` and its `inner` values for later. */
  complexProperties(properties, { type, members }, position, start) {
    const body = {};
    // The deserializer applies a value's own properties before the nested ones (live open11 qe.condition.unknownProperty).
    const own = [],
      inner = [];
    let state = start;
    for (const [name, value] of properties) {
      const spec = members.get(name);
      if (name.includes('@') || spec === null) body[name] = nodeValue(value);
      else if (!spec)
        own.push(() => {
          throw this.fail(
            `The property '${name}' does not exist on type '${NAMESPACE}${type}'. Make sure to only use property names that are defined by the type.`,
            position,
            'unknown-property',
          );
        });
      else {
        body[name] = this.memberValue(name, value, spec, position, inner, state);
        if (spec.structure && !spec.structure.table) state = 'complex.after';
      }
    }
    return { body, own, inner };
  }
  memberValue(name, node, spec, position, late, state) {
    if (spec.enumeration) return this.enumeration(name, node, spec.enumeration, state, late);
    if (spec.collection) return this.complexSet(name, node, spec, position, late, state);
    if (spec.type) {
      if (node.type === 'null' && spec.required)
        throw this.fail(
          `A null value was found for the property named '${name}', which has the expected type 'Edm.${spec.type}[Nullable=False]'. The expected type 'Edm.${spec.type}[Nullable=False]' does not allow null values.`,
          state,
          'null-value',
        );
      return this.scalar(node, spec.type, name, state);
    }
    const { structure } = spec;
    if (structure && node.type !== 'null' && node.type !== 'object') throw this.structureFault(name, node, state);
    if (node.type !== 'object') return nodeValue(node);
    if (structure?.table) return this.entity(node, structure.table, inside(position, 'single'));
    return structure
      ? this.complex(node, structure, inside(position, 'single'), late, 'complex.nested')
      : nodeValue(node);
  }
  // An array or a scalar where a complex value belongs, or a scalar where a collection of them does (live open47 query.*).
  structureFault(name, node, state) {
    return this.fail(
      node.type === 'array'
        ? `A node of type 'StartArray' was read from the JSON reader when trying to read the contents of the property '${name}'; however, a 'StartObject' node or 'PrimitiveValue' node with null value was expected.`
        : navigationValueMessage(name),
      state,
      node.type === 'array' ? 'structure-array' : 'structure-scalar',
    );
  }
  // A collection of scalars: the items are read by its type, a null one is left out (live open47 query.columns*).
  scalarSet(node, type, state) {
    if (node.type === 'null') return null;
    if (node.type !== 'array')
      throw this.fail(
        `An unexpected '${nodeName(node)}' node was found when reading from the JSON reader. A 'StartArray' node was expected.`,
        state,
        `list-${nodeName(node)}`,
      );
    return node.items.map((item) => this.scalar(item, type, '', `${state}.element`)).filter((item) => item !== null);
  }
  // A collection of a complex type: null or an object is refused, each item is read as a value of the type (live open11
  // qe.condition.nullValues, qe.condition.unknownProperty; open47 query.conditions, query.orders).
  complexSet(name, node, { type, structure }, position, late, state) {
    if (type) return this.scalarSet(node, type, state);
    if (!structure || structure.table) return nodeValue(node);
    if (node.type === 'null' || node.type === 'object') {
      const expected = `Collection(${NAMESPACE}${structure.name})[Nullable=True]`;
      throw this.fail(
        `A null value was found for the property named '${name}', which has the expected type '${expected}'. The expected type '${expected}' cannot be null but it can have null values.`,
        state,
        'null-collection',
      );
    }
    if (node.type !== 'array') throw this.structureFault(name, node, state);
    return node.items.map((item, index) => {
      if (item.type !== 'object') return nodeValue(item);
      const start = index ? 'complex.set-next' : 'complex.set-first';
      return this.complex(item, structure, `${position}.set`, late, start);
    });
  }
  enumeration(name, node, members, position, late) {
    if (node.type === 'null') return null;
    if (node.type === 'array' || node.type === 'object')
      throw this.fail(
        `An unexpected '${nodeName(node)}' node was found for property named '${name}' when reading from the JSON reader. A 'PrimitiveValue' node was expected.`,
        position,
        `enum-${nodeName(node)}`,
      );
    if (node.type !== 'string')
      throw this.fail(
        `Cannot read the value '${scalarText(node)}' as a quoted JSON string value.`,
        position,
        'enum-text',
      );
    if (!node.value.trim()) {
      late.push(() => {
        throw plainFault('Must specify valid information for parsing in the string.', '0x0', 500);
      });
      return null;
    }
    const unknown = node.value.split(',').find((part) => !members.has(part.trim()) && !/^\s*[+-]?\d+\s*$/.test(part));
    if (unknown !== undefined)
      late.push(() => {
        throw plainFault(`Requested value '${node.value}' was not found.`, '0x0', 500);
      });
    return node.value;
  }
  parameterName(name, operation, specs) {
    const spec = specs.find((item) => item.name === name);
    if (spec) return spec;
    if (name.startsWith('@') && PARAMETER_TERMS.has(name.slice(1)))
      throw this.fail(
        `The annotation '${name.slice(1)}' was found. This annotation is either not recognized or not expected at the current position.`,
        'operation',
        'type-annotation',
      );
    // Every other annotation is left out of the call.
    const term = /^[^@]*@(.+)$/.exec(name)?.[1];
    if (term && (name.startsWith('@') || !PARAMETER_TERMS.has(term))) return undefined;
    if (term)
      throw this.fail(
        'An OData property annotation was found for a parameter payload; however, parameter payloads do not support OData property annotations.',
        'operation',
        'parameter-annotation',
      );
    throw this.fail(
      `The parameter '${name}' in the request payload is not a valid parameter for the operation '${operation}'.`,
      'operation',
      'unknown-parameter',
    );
  }
  collection(node, read) {
    if (node.type === 'array') return node.items.map(read);
    if (node.type === 'null') return null;
    throw this.fail(
      `When trying to read a null collection parameter value in JSON Light, a node of type 'PrimitiveValue' with the value '${scalarText(node)}' was read from the JSON reader; however, a primitive 'null' value was expected.`,
      'operation',
      'collection-value',
    );
  }

  /** The single value of a property body, as its node. */
  property(payload) {
    this.assertRoot(payload, 'property');
    const typed = payload.root?.properties.find(([name]) => name.endsWith('@odata.type') && name !== '@odata.type');
    if (typed)
      throw this.fail(
        "An OData property annotation 'odata.type' was found. This property annotation is either not recognized or not expected at the current position.",
        'property',
        'property-annotation',
      );
    const names = payload.root.properties.filter(([name]) => !name.includes('@'));
    const other = names.find(([name]) => name !== 'value');
    if (other)
      throw this.fail(
        `A top-level property with name '${other[0]}' was found in the payload; however, property and collection payloads must always have a top-level property with name 'value'.`,
        'property',
        'property-name',
      );
    if (!names.length)
      throw this.fail(
        'No top-level properties were found. A top-level property or collection in JSON Light must be represented as a JSON object with exactly one property which is not an annotation.',
        'property',
        'property-missing',
      );
    this.finish(payload, 'property');
    return names.at(-1)[1];
  }

  /** The link of a $ref body. */
  reference(payload, { allowRelative = false } = {}) {
    this.assertRoot(payload, 'reference');
    const { properties } = payload.root;
    const extra = properties.find(([name]) => !name.startsWith('@'))?.[0];
    if (extra !== undefined)
      throw this.fail(
        `An instance annotation with name '${extra}' or a property annotation for the property with name '${extra}' was found when reading an entity reference link. No OData property or instance annotations are allowed when reading entity reference links.`,
        'reference',
        'reference-name',
      );
    const node = properties.findLast(([name]) => name === '@odata.id')?.[1];
    if (!node)
      throw this.fail(
        "The required property 'odata.id' for an entity reference link was not found.",
        'reference',
        'reference-missing',
      );
    this.textAnnotation(node, 'odata.id', 'reference', 'reference-text');
    if (node.type === 'null')
      throw this.fail(
        "The 'odata.id' property of an entity reference link object cannot have a null value.",
        'reference',
        'reference-name',
      );
    // `$1` names a batch part, so it is resolved before the service asks for an absolute URI.
    const relative =
      !/^(?:https?:\/\/|\$\d+$)/i.test(node.value) && !properties.some(([name]) => name === '@odata.context');
    if (relative && !allowRelative)
      throw this.fail(
        `A relative URI value '${node.value}' was specified in the payload, but the odata.context annotation is missing from the payload. The payload must only contain absolute URIs or the odata.context annotation must be on the payload.`,
        'reference',
        'reference-relative',
      );
    this.finish(payload, 'reference');
    return node.value;
  }
}
export const createPayloadReader = (model, options) => new PayloadReader(model, options);

// The CLR type of an untyped property value: every number that is not an Int32 is a Double here.
function clrType(node) {
  if (node.type === 'array') return 'Microsoft.OData.ODataCollectionValue';
  if (node.type === 'object') return 'Microsoft.OData.ODataResourceValue';
  if (node.type === 'number') return numberType(node.text) === 'Int32' ? 'System.Int32' : 'System.Double';
  return node.type === 'boolean' ? 'System.Boolean' : 'System.String';
}
const unexpectedType = (found, expected) =>
  plainFault(`The property provided was of type ${found}, when the expected was of type ${expected}`, '0x80060888');

const PROPERTY_VALUES = {
  String(node, found, { choices }) {
    if (node.type === 'string') return node.value;
    if (choices) throw unexpectedType(found, 'System.String');
    throw plainFault(`Incorrect type of attribute value ${found}`, '0x80040203');
  },
  Int32(node, found, { state }) {
    if (found === 'System.Int32') return Number(node.text);
    if (state) throw unexpectedType(found, 'System.Int32');
    throw plainFault(`Incorrect attribute value type ${found}`, '0x80040203');
  },
  Double(node, found, { name }) {
    if (found === 'System.Double') return Number(node.text);
    throw plainFault(
      `Invalid Attribute Value Type for ${name}. Expected: Double (either Decimal or Float or Money), Found: ${found}`,
      '0x80044354',
    );
  },
  Decimal(node, found, column) {
    if (column.money && found !== 'System.Double') throw unexpectedType(found, 'System.Decimal');
    const value = PROPERTY_VALUES.Double(node, found, column);
    if (Math.abs(value) < 7.922816251426434e28) return convertScalar(node, 'Decimal');
    throw plainFault('Value was either too large or too small for a Decimal.', '0x0', 500);
  },
  // A BigInt column takes no string and no Double; IEEE754Compatible does not apply to the untyped value (live cov8-writes
  // writes.r8-ieee754-decimal-on-row.big.*.put.*).
  Int64(node, found, { name, entity }) {
    if (found === 'System.Int32') return Number(node.text);
    throw plainFault(
      `Type Mismatch: Type of Attribute: ${entity}.${name} is: System.Int64. However, Type of passed-in value is: ${found}`,
      '0x80040203',
    );
  },
  Boolean(node, found, { name, entity }) {
    if (node.type === 'boolean') return node.value;
    throw new DataError(
      `Error converting attribute value to Property: Attribute [${name}], Attribute type [bit] of Entity [${entity}] with value of type [${found}]: [System.InvalidCastException: Specified cast is not valid.]`,
      400,
      'InvalidRequest',
      { innerCode: '0x80044354', dataverseReader: { position: 'property', reason: 'boolean-cast' } },
    );
  },
  Date(node, found, { now }) {
    if (node.type !== 'string') throw unexpectedType(found, 'Microsoft.OData.Edm.Date');
    // This writer reads any date the DateTime parser reads, and keeps its day.
    const value = convertedText(node, 'Date', now) ?? convertedText(node, 'DateTimeOffset', now)?.slice(0, 10);
    if (value && value !== MINIMUM_INSTANT.slice(0, 10)) return value;
    throw plainFault(`String '${node.value}' was not recognized as a valid Date.`, '0x0', 500);
  },
  DateTimeOffset(node, found, { now }) {
    if (node.type !== 'string') throw unexpectedType(found, 'System.DateTimeOffset');
    const value = convertedText(node, 'DateTimeOffset', now);
    if (value !== null && (value !== MINIMUM_INSTANT || node.value.startsWith('0001'))) return value;
    throw plainFault(
      `ConvertToDateTimeOffset: Failed to parse DateTime from ${node.value}; context: Microsoft.Crm.BusinessEntities.ExecutionContext`,
      '0x8004023b',
      405,
    );
  },
  Binary(node) {
    if (node.type !== 'string') throw plainFault('Object reference not set to an instance of an object.', '0x0', 500);
    if (!node.value.trim()) throw plainFault('An unexpected error occurred.', '0x80040216');
    const cause = base64Fault(node.value);
    if (cause) throw plainFault(cause, '0x0', 500);
    return node.value.replace(/\s/g, '');
  },
};
function convertedText(node, type, now) {
  try {
    return convertScalar(node, type, { now });
  } catch (error) {
    if (error instanceof ConversionFault) return null;
    throw error;
  }
}

/**
 * The value of a property PUT. The reader converts nothing here: each column type refuses the CLR types it does not take.
 * `column` is { name, type, entity, state, now }, type an EDM name or null. Returns the value the store takes.
 */
export function propertyValue(node, column) {
  if (node.type === 'null') return null;
  return PROPERTY_VALUES[column.type]?.(node, clrType(node), column) ?? nodeValue(node);
}
