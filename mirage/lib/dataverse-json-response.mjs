import { fieldKind, isDateOnlyField } from './dataverse-values.mjs';
import { isElastic, recordKey } from './dataverse-elastic.mjs';
import { roundTripDouble } from './dataverse-json-reader.mjs';
import {
  decimalParts,
  exactNumeric,
  fixedScaleNumeric,
  isExactNumeric,
  lexicalNumeric,
  stringifyExactJson,
} from './exact-numeric.mjs';
import { typedJson } from './dataverse-typed-json.mjs';
import { BULK_ACTIONS, KEEP_ORDER, orderAnnotations } from './dataverse-odata.mjs';

// Accept controls response metadata independently of the request body's Content-Type.
function jsonParameters(accept) {
  const ranges = String(accept ?? '').split(',');
  for (const range of ranges) {
    const [type, ...params] = range.split(';').map((item) => item.trim().toLowerCase());
    if (type !== 'application/json') continue;
    const values = new Map();
    for (const param of params) {
      const [key, value] = param.split('=');
      values.set(key.trim(), value?.trim().replace(/^"|"$/g, ''));
    }
    if (Number(values.get('q')) !== 0) return values;
  }
  return new Map();
}
/** The form of its answer a request asks for: none, minimal, full or undefined. */
export const metadataLevel = (c) => jsonParameters(acceptedType(c.headers?.accept, c.url)).get('odata.metadata');
export const fullMetadata = (c) => metadataLevel(c) === 'full';

const JSON_RANGE = /(?:^|,)\s*(?:application\/json|application\/\*|\*\/\*)\s*(?:;|,|$)/i;
export const STREAMING_TYPE = 'application/json; odata.metadata=minimal; odata.streaming=true';

/** The Accept value a request is answered with: a JSON $format replaces the header, also when the option is then refused. */
export function acceptedType(accept, url) {
  const format = url?.searchParams.get('$format');
  return format && /^application\/json\s*;/i.test(format) ? format : accept;
}

export function dataverseJsonResponse(result, accept, layoutOf) {
  if (!accept || !result.body || typeof result.body !== 'object' || Buffer.isBuffer(result.body)) return result;
  const streamed = streamingAnswer(result, accept);
  if (streamed) return streamed;
  const params = jsonParameters(accept);
  const level = params.get('odata.metadata');
  const stream = params.get('odata.streaming');
  if (!['none', 'full', 'minimal'].includes(level) && !['true', 'false'].includes(stream)) return result;
  const headers = { ...result.headers };
  const key = Object.keys(headers).find((k) => k.toLowerCase() === 'content-type') ?? 'Content-Type';
  const type = headers[key] ?? 'application/json';
  // A refused $value names no level (live q17w p.single.80).
  if (headers[key] === 'application/json' && result.status >= 400) return result;
  // What routing answers itself names no metadata level (live open30 pathFull.009).
  if (!/^application\/json\b/i.test(type) || type === `application/json${CHARSET}`) return result;
  // Grouped rows have no full form (live open28 *.034 to *.038); an answer with linked columns keeps its charset (*.037).
  const metadata = level === 'none' || (level === 'full' && !result.grouped) ? level : 'minimal';
  const charset = type.endsWith(CHARSET) ? CHARSET : '';
  const streaming = ['true', 'false'].includes(stream) ? '; odata.streaming=' + stream : '';
  // A level the request does not name is added after its own parameters.
  headers[key] = level
    ? `application/json; odata.metadata=${metadata}${streaming}${charset}`
    : `application/json${streaming}; odata.metadata=${metadata}`;
  return { ...result, headers, body: negotiatedBody(result.body, metadata, layoutOf) };
}

// A request that accepts no JSON is answered with the service's first media type (live q17 s.raw.accept.atom, .xml, .text).
function streamingAnswer(result, accept) {
  if (!JSON_RANGE.test(accept) && (result.status ?? 200) < 300) {
    const { 'Content-Type': type, ...headers } = result.headers ?? {};
    if (type === undefined || type === 'application/json; odata.metadata=minimal')
      return { ...result, headers: { ...headers, 'Content-Type': STREAMING_TYPE } };
  }
  return undefined;
}

// The body at the negotiated metadata level.
function negotiatedBody(body, metadata, layoutOf) {
  const context = body['@odata.context'];
  const responseType =
    metadata === 'full' && typeof context === 'string' && /#Microsoft\.Dynamics\.CRM\.\w+Response$/.test(context);
  if (metadata === 'none' && Array.isArray(body.value) && context?.endsWith('/$metadata')) return absoluteSets(body);
  return responseType ? typedResponse(body, context.slice(context.lastIndexOf('#')), layoutOf) : body;
}

// Without a context to resolve them against, the sets of the service document are written with their whole address.
const absoluteSets = (body) => ({
  ...body,
  value: body.value.map((item) => ({ ...item, url: body['@odata.context'].replace('$metadata', item.url) })),
});
// An operation answers its response type, each value with the type it is declared with.
function typedResponse({ '@odata.context': context, ...values }, type, layoutOf) {
  const typed = layoutOf ? typedJson(values, type.split('.').at(-1), layoutOf) : values;
  return { '@odata.context': context, ...typed, '@odata.type': type };
}

// OData 4.01 writes its own annotations and the type names of its values without their prefix.
const unprefixed = (value) => {
  if (Array.isArray(value)) return value.map(unprefixed);
  if (!value || typeof value !== 'object' || isExactNumeric(value) || Buffer.isBuffer(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const name = key.replace('@odata.', '@');
      const primitive = name.endsWith('@type') && name !== '@type' && typeof item === 'string';
      return [name, primitive ? item.replace(/^#(?=\w+$)/, '') : unprefixed(item)];
    }),
  );
};
export const acceptsOData401 = (headers) => String(headers['odata-maxversion'] ?? '').trim() === '4.01';

/** The answer of a request that accepts OData 4.01 (OData-MaxVersion). A response without content keeps 4.0. */
export function dataverse401Response(result, headers = {}) {
  if (!acceptsOData401(headers)) return result;
  const { body } = result;
  if (!body || typeof body !== 'object' || Buffer.isBuffer(body)) return result;
  // The names no longer tell annotations apart, so the order is settled first and kept.
  const none = /odata\.metadata=none/.test(result.headers?.['Content-Type'] ?? result.headers?.['content-type'] ?? '');
  const named = unprefixed(orderAnnotations(body, none));
  Object.defineProperty(named, KEEP_ORDER, { value: true });
  return { ...result, headers: { ...result.headers, 'OData-Version': '4.01' }, body: named };
}

/** The content type of a FetchXML answer with linked columns. */
const CHARSET = '; charset=utf-8';
export const LINKED_JSON_TYPE = 'application/json; odata.metadata=minimal' + CHARSET;

export function dataverseJson(body, contentType) {
  const text = stringifyExactJson(orderAnnotations(body, contentType?.includes('odata.metadata=none')));
  // A FetchXML answer with linked columns is the one JSON body that names its charset and keeps its text unescaped.
  if (contentType?.endsWith(CHARSET)) return text;
  // The JSON writer escapes every non-ASCII UTF-16 code unit, including both halves of a surrogate pair.
  return text.replace(/[\u0080-\uffff]/g, (unit) => String.raw`\u${unit.codePointAt(0).toString(16).padStart(4, '0')}`);
}

// The parts of an image column are typed on their own: image(name) tells whether the column is one.
function edmType(key, definition, mapping, image) {
  if (key === mapping.idColumn || key === 'ownerid' || /^_.+_value$/.test(key)) return '#Guid';
  if (image?.(key)) return '#Binary';
  const part = /^(\w+?)(id|_timestamp)$/.exec(key);
  if (part && image?.(part[1])) return part[2] === 'id' ? '#Guid' : '#Int64';
  if (key === 'versionnumber' || definition?.dataverseType === 'bigint') return '#Int64';
  switch (fieldKind(definition)) {
    case 'guid':
      return '#Guid';
    case 'money':
    case 'decimal':
      return '#Decimal';
    case 'datetime':
      return isDateOnlyField(definition) ? '#Date' : '#DateTimeOffset';
    default:
      return null;
  }
}

// Dataverse JSON uses the storage scale for decimal values, separately from display precision.
// Never round a higher precision column or coerce a large double through an integer.
export function jsonNumber(value, definition) {
  const type = fieldKind(definition);
  if (type === 'double' && Number.isSafeInteger(value)) return fixedScaleNumeric(value, 1, 'Literal');
  // A double outside the fixed range is written with the exponent .NET writes.
  if (type === 'double' && typeof value === 'number') return lexicalNumeric(value, roundTripDouble(value));
  // Row projection wraps even ordinary money in a fixed-scale token. Keep the original token
  // when the exact numeric reader cannot collapse it to a Number without losing digits.
  if (isExactNumeric(value) && isExactNumeric(exactNumeric(value))) return value;
  if ((type === 'decimal' || type === 'money') && (typeof value === 'number' || isExactNumeric(value))) {
    // Ten digits for every decimal and money column. Only exchangerate declares more and is written with its own twelve.
    const scale = Math.max(10, definition?.precision ?? 0);
    const parts = decimalParts(value);
    if (parts && parts.scale <= scale) return fixedScaleNumeric(value, scale, type === 'money' ? 'Money' : 'Decimal');
  }
  return value;
}

export function httpProperty(c, mapping, key, value, readDefinition) {
  if (!c.dataverseHttpReader) return { value };
  const definition = readDefinition(mapping, key);
  const type = fullMetadata(c) && edmType(key, definition, mapping, imageOf(mapping, readDefinition));
  return { ...(type ? { '@odata.type': type } : {}), value: jsonNumber(value, definition) };
}

// Concrete actions bind to the selected table. Bulk actions bind to Collection(mscrm.crmbaseentity).
export function httpCollectionActions(c, mapping, body) {
  if (!fullMetadata(c)) return;
  const ns = 'Microsoft.Dynamics.CRM.';
  const base = c.origin + '/api/data/' + c.version + '/' + mapping.entitySet + '/';
  const advertise = (title, path) => {
    body['#' + ns + title] = { title, target: base + path + ns + title };
  };
  for (const title of c.collectionActions?.(mapping.logicalName) ?? []) advertise(title, '');
  for (const title of BULK_ACTIONS) advertise(title, ns + 'crmbaseentity/');
  for (const title of c.collectionFunctions?.(mapping.logicalName) ?? []) {
    advertise(title, '');
    body['#' + ns + title].target += '()';
  }
}

const imageOf = (mapping, readDefinition) => (name) => {
  const definition = readDefinition(mapping, name);
  return String(definition?.dataverseType ?? definition?.type ?? '').toLowerCase() === 'image';
};

const LOOKUP_KINDS = new Set(['lookup', 'customer', 'owner']);
const isExpanded = (value) => value !== null && typeof value === 'object' && !isExactNumeric(value);
// Encode the partition as a path value, leaving the key predicate's OData punctuation intact.
function addressKey(mapping, id, partition) {
  if (!isElastic(mapping) || partition == null) return id;
  return recordKey(mapping, { [mapping.idColumn]: id, partitionid: encodeURIComponent(partition) });
}

/** The numbers of a row as the Web API writes them and, under full metadata, the types of its values and its own address. */
export function httpRow(c, mapping, row, readDefinition) {
  const full = fullMetadata(c);
  const image = imageOf(mapping, readDefinition);
  for (const key of Object.keys(row)) {
    if (key.includes('@')) continue;
    const value = row[key];
    if (!full && typeof value !== 'number' && !isExactNumeric(value)) continue;
    const definition = readDefinition(mapping, key);
    row[key] = jsonNumber(value, definition);
    // A lookup of a table that holds its value under its own name is an id (organizationid of a user or a team).
    const plainLookup = typeof value === 'string' && fieldKind(definition) === 'lookup' && !key.startsWith('_');
    const type = full && !isExpanded(value) && (plainLookup ? '#Guid' : edmType(key, definition, mapping, image));
    // A null has no type of its own to state.
    if (type && value != null) row[key + '@odata.type'] = type;
  }
  const id = row[mapping.idColumn];
  if (!full || !id) return row;
  const edit = mapping.entitySet + '(' + addressKey(mapping, id, row.partitionid) + ')';
  const url = c.origin + '/api/data/' + c.version + '/' + edit;
  row['@odata.type'] = '#Microsoft.Dynamics.CRM.' + mapping.logicalName;
  row['@odata.id'] = url;
  row['@odata.editLink'] = edit;
  return row;
}

/** A linked column of a joined row: its number as the Web API writes it and, under full metadata, the type of its value. */
export function httpLinkedColumn(c, row, { key, name, definition }, mapping, readDefinition) {
  if (row[key] == null) return;
  row[key] = jsonNumber(row[key], definition);
  if (!fullMetadata(c)) return;
  const lookup = LOOKUP_KINDS.has(fieldKind(definition));
  const type = lookup ? '#Guid' : edmType(name, definition, mapping, imageOf(mapping, readDefinition));
  if (type) row[key + '@odata.type'] = type;
}

/** The links of a row to the named navigations, below `url`. */
export function linkNavigations(row, url, names) {
  for (const name of names) {
    row[name + '@odata.associationLink'] = url + '/' + name + '/$ref';
    row[name + '@odata.navigationLink'] = url + '/' + name;
  }
}
/** The operations bound to a row. One that several tables share is told apart by its parameters. */
export function linkOperations(row, url, operations, { nested = false } = {}) {
  for (const { name, parameters, shared } of operations) {
    const title = 'Microsoft.Dynamics.CRM.' + name;
    const given = shared && parameters.length ? '(' + parameters.map((item) => item + '=@' + item).join(',') + ')' : '';
    // The title of one on an expanded row is the bare name.
    row['#' + title + (shared ? '(' + parameters.join(',') + ')' : '')] = {
      title: nested ? name : title,
      target: url + '/' + title + given,
    };
  }
}
