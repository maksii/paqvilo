// The rows a function call names in a parameter alias, read by the URI parser before the operation runs: a JSON object with an
// @odata.id link, or with @odata.type and the row's key (live cov-operations ref-*).
import { DataError } from './data-error.mjs';
import { entitySetOwner } from './dataverse-values.mjs';

const CRM_TYPE = /^#?Microsoft\.Dynamics\.CRM\.([a-z_]\w*)$/i;
const DATA_ROOT = /^[a-z][a-z\d+.-]*:\/\/[^/]+\/api\/data\/v\d+(?:\.\d+)?\//i;

const parserError = (message, status = 400) =>
  new DataError(message, status, status === 404 ? 'UnknownEntity' : 'InvalidRequest', {
    httpStatus: status,
    innerCode: '0x80060888',
    route: true,
  });

// Whether every bracket the JSON text opens is closed, outside its strings.
function balanced(text) {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '\\') i++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth--;
  }
  return depth === 0 && !quoted;
}

/** The link of a reference without the service root or a leading slash: `set(key)`. */
export const relativeLink = (link) => String(link).replace(DATA_ROOT, '').replace(/^\/+/, '');

/**
 * The link a reference parameter names: its @odata.id (relative to the service root), or `set(id)` for a typed reference
 * that holds the row's primary key. Anything else is returned as it is.
 */
export function referenceLink(value, store) {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return value;
    }
  }
  if (typeof parsed === 'string') return relativeLink(parsed);
  if (typeof parsed?.['@odata.id'] === 'string') return relativeLink(parsed['@odata.id']);
  const logical = CRM_TYPE.exec(String(parsed?.['@odata.type'] ?? ''))?.[1];
  if (!logical) return parsed?.['@odata.id'];
  let mapping;
  try {
    mapping = store.resolveMapping(logical);
  } catch {
    return undefined;
  }
  const id = parsed[mapping.idColumn];
  return typeof id === 'string' && mapping.entitySet ? `${mapping.entitySet}(${id})` : undefined;
}

const entitySetKnown = (store, name) =>
  entitySetOwner(store.state.mappings, name) !== undefined || store.virtualTable?.(name)?.mapping?.entitySet === name;

// An alternate key in a link: the parser reads a quoted value as a token, which is no literal.
function assertLinkKey(key) {
  const pair = /^\s*\w+\s*=\s*'((?:[^']|'')*)'/.exec(key);
  if (!pair) return;
  const token = /^\w+/.exec(pair[1])?.[0] ?? pair[1];
  throw parserError(`Expected literal type token but found token '${token}'.`);
}

function assertLink(link, store) {
  const match = /^([A-Za-z_]\w*)(?:\((.*)\))?/.exec(relativeLink(link));
  if (!match) return;
  if (!entitySetKnown(store, match[1])) throw parserError(`Resource not found for the segment '${match[1]}'.`, 404);
  if (match[2] !== undefined) assertLinkKey(match[2]);
}

function assertTyped(value, store) {
  const logical = CRM_TYPE.exec(String(value['@odata.type'] ?? ''))?.[1];
  if (!logical) return;
  let mapping;
  try {
    mapping = store.resolveMapping(logical);
  } catch {
    return;
  }
  // The service reads the typed object, so its refusal is the service's (live cov-operations operations.ref-type-without-id).
  if (value[mapping.idColumn] == null)
    throw new DataError(
      'EdmEntityObject passed has neither primary or alternate key values set.',
      400,
      'InvalidRequest',
      {
        innerCode: '0x80060888',
      },
    );
}

// A parameter that names a parameter alias: name=@alias.
const ALIASED_PARAMETER = /([A-Za-z_]\w*)\s*=\s*(@[A-Za-z_]\w*)/g; // NOSONAR: one request's parameter text; a lookbehind that kept the leftmost names (a digit may precede one) costs as much
/**
 * Reads each row reference a function's parameter aliases give, as the URI parser does: an unbalanced JSON value, a link to
 * a set the service does not know, an alternate key in a link and a typed object without its key are refused.
 * parameters: the declaration's row-typed parameters, [{ name }].
 */
export function assertFunctionReferences(parameters, paramsText, searchParams, store) {
  for (const [, name, alias] of String(paramsText ?? '').matchAll(ALIASED_PARAMETER)) {
    if (!parameters.some((item) => item.name === name)) continue;
    const text = searchParams?.get?.(alias)?.trim();
    if (!text?.startsWith('{')) continue;
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      if (!balanced(text)) throw parserError('Found an unbalanced bracket expression.');
      continue;
    }
    if (typeof value?.['@odata.id'] === 'string') assertLink(value['@odata.id'], store);
    else if (value && typeof value === 'object') assertTyped(value, store);
  }
}
