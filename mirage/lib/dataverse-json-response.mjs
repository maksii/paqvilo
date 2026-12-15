import { fieldKind, isDateOnlyField } from './dataverse-values.mjs';
import { decimalParts, exactNumeric, fixedScaleNumeric, isExactNumeric, stringifyExactJson } from './exact-numeric.mjs';
import { BULK_ACTIONS, orderAnnotations } from './dataverse-odata.mjs';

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
const fullMetadata = (c) =>
  c.headers?.accept?.includes('=') && jsonParameters(c.headers.accept).get('odata.metadata') === 'full';

export function dataverseJsonResponse(result, accept) {
  if (!accept || !result.body || typeof result.body !== 'object' || Buffer.isBuffer(result.body)) return result;
  const params = jsonParameters(accept);
  const level = params.get('odata.metadata');
  const stream = params.get('odata.streaming');
  if (!['none', 'full', 'minimal'].includes(level) && !['true', 'false'].includes(stream)) return result;
  const headers = { ...result.headers };
  const key = Object.keys(headers).find((k) => k.toLowerCase() === 'content-type') ?? 'Content-Type';
  const type = headers[key] ?? 'application/json';
  if (!/^application\/json\b/i.test(type)) return result;
  const metadata = level === 'none' || level === 'full' ? level : 'minimal';
  const streaming = ['true', 'false'].includes(stream) ? '; odata.streaming=' + stream : '';
  headers[key] = 'application/json; odata.metadata=' + metadata + streaming;
  const body = result.body;
  const context = body['@odata.context'];
  const responseType =
    metadata === 'full' && typeof context === 'string' && /#Microsoft\.Dynamics\.CRM\.\w+Response$/.test(context);
  return {
    ...result,
    headers,
    body: responseType ? { ...body, '@odata.type': context.slice(context.lastIndexOf('#')) } : body,
  };
}

export function dataverseJson(body, contentType) {
  // The JSON writer escapes every non-ASCII UTF-16 code unit, including both halves of a surrogate pair.
  return stringifyExactJson(orderAnnotations(body, contentType?.includes('odata.metadata=none'))).replace(
    /[\u0080-\uffff]/g,
    (unit) => String.raw`\u${unit.codePointAt(0).toString(16).padStart(4, '0')}`,
  );
}

function edmType(key, definition, mapping) {
  if (key === mapping.idColumn || /^_.+_value$/.test(key)) return '#Guid';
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
function jsonNumber(value, definition) {
  const type = fieldKind(definition);
  if (type === 'double' && Number.isSafeInteger(value)) return fixedScaleNumeric(value, 1, 'Literal');
  // Row projection wraps even ordinary money in a fixed-scale token. Keep the original token
  // when the exact numeric reader cannot collapse it to a Number without losing digits.
  if (isExactNumeric(value) && isExactNumeric(exactNumeric(value))) return value;
  if ((type === 'decimal' || type === 'money') && (typeof value === 'number' || isExactNumeric(value))) {
    const parts = decimalParts(value);
    if (parts && parts.scale <= 10 && (definition?.precision ?? 0) <= 10)
      return fixedScaleNumeric(value, 10, type === 'money' ? 'Money' : 'Decimal');
  }
  return value;
}

export function httpProperty(c, mapping, key, value, definition) {
  if (!c.dataverseHttpReader) return { value };
  const type = fullMetadata(c) && edmType(key, definition, mapping);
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
}

export function httpRow(c, mapping, row, readDefinition) {
  const full = fullMetadata(c);
  for (const key of Object.keys(row)) {
    if (key.includes('@')) continue;
    const value = row[key];
    if (!full && typeof value !== 'number' && !isExactNumeric(value)) continue;
    const definition = readDefinition(mapping, key);
    row[key] = jsonNumber(value, definition);
    const type = full && edmType(key, definition, mapping);
    if (type) row[key + '@odata.type'] = type;
  }
  const id = row[mapping.idColumn];
  if (!full || !id) return row;
  const edit = mapping.entitySet + '(' + id + ')';
  const url = c.origin + '/api/data/' + c.version + '/' + edit;
  row['@odata.type'] = '#Microsoft.Dynamics.CRM.' + mapping.logicalName;
  row['@odata.id'] = url;
  row['@odata.editLink'] = edit;
  for (const [key, navigation] of Object.entries(row)) {
    if (!key.endsWith('@Microsoft.Dynamics.CRM.associatednavigationproperty') || typeof navigation !== 'string')
      continue;
    row[navigation + '@odata.associationLink'] = url + '/' + navigation + '/$ref';
    row[navigation + '@odata.navigationLink'] = url + '/' + navigation;
  }
  return row;
}
