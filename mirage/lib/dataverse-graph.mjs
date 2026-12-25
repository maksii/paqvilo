// A small Microsoft Graph fixture on the Dataverse listener (dataverse.graphUsers): read-only lookups of the people of
// dataverse.users for an application's directory checks. Shapes follow the Microsoft Graph documentation (user-list,
// user-get, errors, advanced queries); nothing here was recorded from the service. Whatever the fixture does not have is
// refused with a Graph error, never answered with an empty result. Permissions are not checked.
import { randomUUID } from 'node:crypto';
import { GRAPH_AUDIENCES } from './dataverse-auth.mjs';

export const GRAPH_PATH = /^\/(?:v1\.0|beta)(?:\/|$)/i;
const ROUTE = /^\/v1\.0\/(me|users(?:\/([^/]+))?)\/?$/i;
const DEFAULT_PAGE = 100;
const LARGEST_PAGE = 999;
// The default property set of a user (Learn, "Get a user"); this fixture has no other property.
const PROPERTIES = [
  'businessPhones',
  'displayName',
  'givenName',
  'jobTitle',
  'mail',
  'mobilePhone',
  'officeLocation',
  'preferredLanguage',
  'surname',
  'userPrincipalName',
  'id',
];
const FILTERABLE = ['displayName', 'givenName', 'surname', 'mail', 'userPrincipalName', 'id'];
const COLLECTION_OPTIONS = ['$filter', '$select', '$top', '$count', '$skiptoken'];
const ONLY = 'It reads /v1.0/me, /v1.0/users and /v1.0/users/{id or userPrincipalName}.';
const FILTERS = `It filters with eq and startswith on ${FILTERABLE.join(', ')} (id with eq only), joined by or.`;

class GraphError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const notHere = (what) => new GraphError(501, 'notImplemented', `This simulator does not have ${what}.`);
const invalid = (message) => new GraphError(400, 'BadRequest', message);
const noFilter = (what) =>
  new GraphError(400, 'Request_UnsupportedQuery', `This simulator does not have ${what}. ${FILTERS}`);
const missing = (key) =>
  new GraphError(
    404,
    'Request_ResourceNotFound',
    `Resource '${key}' does not exist or one of its queried reference-property objects are not present. This simulator has only the users of dataverse.users.`,
  );

// The first word of the full name is the given name, the rest the surname.
function userOf({ objectId, domainname, fullname }) {
  const [givenName, ...rest] = String(fullname).trim().split(/\s+/);
  return {
    businessPhones: [],
    displayName: fullname,
    givenName,
    jobTitle: null,
    mail: domainname,
    mobilePhone: null,
    officeLocation: null,
    preferredLanguage: null,
    surname: rest.join(' ') || null,
    userPrincipalName: domainname,
    id: objectId,
  };
}

const propertyNamed = (names, name) => names.find((item) => item.toLowerCase() === String(name).toLowerCase());
const lower = (value) => String(value ?? '').toLowerCase();

// One comparison: startswith(property,'text') or property eq 'text'; a quote inside the text is written twice.
const STARTS_WITH = /^startswith\(\s*(\w+)\s*,\s*'((?:[^']|'')*)'\s*\)/i;
const EQUALS = /^(\w+)\s+eq\s+'((?:[^']|'')*)'/i;
function comparison(text) {
  const prefix = STARTS_WITH.exec(text);
  const match = prefix ?? EQUALS.exec(text);
  if (!match) throw noFilter(`the filter '${text}'`);
  const [whole, name, literal] = match;
  const property = propertyNamed(FILTERABLE, name);
  if (!property) throw noFilter(`a filter on '${name}'`);
  if (prefix && property === 'id') throw noFilter('startswith on id');
  const wanted = lower(literal.replaceAll("''", "'"));
  const test = prefix
    ? (user) => user[property] !== null && lower(user[property]).startsWith(wanted)
    : (user) => user[property] !== null && lower(user[property]) === wanted;
  return { length: whole.length, test };
}

// comparison ('or' comparison)*, each optionally in parentheses. Text is compared without regard to letter case.
function filterOf(source) {
  const tests = [];
  let rest = source.trim();
  for (;;) {
    const grouped = rest.startsWith('(');
    if (grouped) rest = rest.slice(1).trimStart();
    const { length, test } = comparison(rest);
    tests.push(test);
    rest = rest.slice(length).trimStart();
    if (grouped) {
      if (!rest.startsWith(')')) throw noFilter(`the filter '${source}'`);
      rest = rest.slice(1).trimStart();
    }
    if (!rest) return (user) => tests.some((item) => item(user));
    const joined = /^or\s+/i.exec(rest);
    if (!joined) throw noFilter(`the filter '${source}'`);
    rest = rest.slice(joined[0].length);
  }
}

// The query options of a request; anything else, and an option given twice, is refused.
function optionsOf(params, allowed) {
  const options = {};
  for (const [name, value] of params) {
    if (!allowed.includes(name)) throw notHere(`the query option '${name}' here`);
    if (name in options) throw invalid(`The query option '${name}' is specified more than once.`);
    options[name] = value;
  }
  return options;
}

function selectionOf(value) {
  if (value === undefined) return null;
  return value.split(',').map((name) => {
    const property = propertyNamed(PROPERTIES, name.trim());
    if (!property) throw notHere(`the user property '${name.trim()}'. A user here has ${PROPERTIES.join(', ')}`);
    return property;
  });
}

const projected = (user, selection) =>
  selection ? Object.fromEntries(selection.map((name) => [name, user[name]])) : user;
function contextOf(origin, selection, single) {
  const columns = selection ? `(${selection.join(',')})` : '';
  return `${origin}/v1.0/$metadata#users${columns}${single ? '/$entity' : ''}`;
}

function pageSize(value) {
  if (value === undefined) return DEFAULT_PAGE;
  if (!/^\d{1,3}$/.test(value) || Number(value) < 1 || Number(value) > LARGEST_PAGE)
    throw invalid(`Invalid page size specified: '${value}'. It must be between 1 and ${LARGEST_PAGE}.`);
  return Number(value);
}

function collection({ users, url, origin, headers }) {
  const options = optionsOf(url.searchParams, COLLECTION_OPTIONS);
  const selection = selectionOf(options.$select);
  const top = pageSize(options.$top);
  const skip = options.$skiptoken ?? '0';
  if (!/^\d{1,9}$/.test(skip)) throw invalid('The $skiptoken is not one this simulator issued.');
  if (options.$count !== undefined && !['true', 'false'].includes(options.$count))
    throw invalid(`'${options.$count}' is not a value of $count.`);
  const matched = options.$filter === undefined ? users : users.filter(filterOf(options.$filter));
  const start = Number(skip);
  const body = { '@odata.context': contextOf(origin, selection) };
  // Without ConsistencyLevel: eventual the service ignores $count=true (Learn, advanced queries).
  if (options.$count === 'true' && lower(headers.consistencylevel) === 'eventual')
    body['@odata.count'] = matched.length;
  if (start + top < matched.length) {
    const next = new URLSearchParams(url.searchParams);
    next.set('$skiptoken', String(start + top));
    body['@odata.nextLink'] = `${origin}${url.pathname}?${next}`;
  }
  body.value = matched.slice(start, start + top).map((user) => projected(user, selection));
  return body;
}

function single(user, { url, origin }) {
  const selection = selectionOf(optionsOf(url.searchParams, ['$select']).$select);
  return { '@odata.context': contextOf(origin, selection, true), ...projected(user, selection) };
}

function decoded(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw invalid('The request URL is not valid.');
  }
}

// The claims of the request's bearer token: a token of this authority for Graph, issued under any of its names.
function caller({ verify, headers }) {
  const refused = (message) => new GraphError(401, 'InvalidAuthenticationToken', message);
  if (!headers.authorization) throw refused('Access token is empty.');
  const verdict = verify(headers.authorization, GRAPH_AUDIENCES);
  if (verdict.ok) return verdict.claims;
  if (verdict.reason === 'audience') throw refused('Access token validation failure. Invalid audience.');
  if (verdict.reason === 'expired') throw refused('Lifetime validation failed, the token is expired.');
  throw refused('Access token validation failure.');
}

function read(request) {
  const claims = caller(request);
  const { method, url } = request;
  const route = ROUTE.exec(url.pathname);
  if (!route) throw notHere(`${url.pathname}. ${ONLY}`);
  if (method !== 'GET') throw notHere(`${method} ${url.pathname}: it only reads users`);
  const [, name, key] = route;
  const users = request.users.map(userOf);
  if (lower(name) === 'me') {
    if (claims.idtyp !== 'user') throw invalid('/me request is only valid with delegated authentication flow.');
    const own = users.find((user) => lower(user.id) === lower(claims.oid));
    if (!own) throw missing(claims.oid);
    return single(own, request);
  }
  if (!key) return collection({ ...request, users });
  const wanted = decoded(key);
  // A function or segment of the collection (delta, $count) is not a user's name.
  if (/^(?:\$|delta(?:\(|$))/i.test(wanted)) throw notHere(`${url.pathname}. ${ONLY}`);
  const found = users.find((user) => [user.id, user.userPrincipalName].some((item) => lower(item) === lower(wanted)));
  if (!found) throw missing(wanted);
  return single(found, request);
}

/**
 * The answer to a request on a Graph path. `request` holds the method (HEAD as GET), url, headers, origin (the one the
 * request reached), users (dataverse.users), verify(bearer, audiences) (dataverse-names.mjs verifyGraph) and now (the
 * server's time in epoch milliseconds).
 */
export function graphAnswer(request) {
  const requestId = randomUUID();
  const ids = { 'request-id': requestId, 'client-request-id': request.headers['client-request-id'] ?? requestId };
  const answer = (status, body, extra = {}) => ({
    status,
    bare: true, // none of the Dataverse response headers
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache', ...ids, ...extra },
    body,
  });
  try {
    return answer(200, read(request));
  } catch (error) {
    if (!(error instanceof GraphError)) throw error;
    return answer(
      error.status,
      {
        error: {
          code: error.code,
          message: error.message,
          innerError: { date: new Date(request.now).toISOString().slice(0, 19), ...ids },
        },
      },
      error.status === 401 ? { 'www-authenticate': 'Bearer' } : {},
    );
  }
}
