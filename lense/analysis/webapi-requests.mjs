// The Web API requests of page code: the table, the method, the columns a query names and the names a body sends. Only
// literal text counts; every part that is built at run time is left out and named as a reason.
import {
  concreteFetch,
  decodeQueryValue,
  extractApiExpressions,
  PLACEHOLDER,
  readConcatenation,
  readLiteral,
  routeShape,
  splitQuery,
} from '../../mirage/lib/webapi-requests.mjs';
import { parseXmlDocument } from '../../mirage/lib/fetchxml-engine.mjs';
import { ScriptScan, trailingRun, variablePattern } from './script-scan.mjs';

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const COLUMN = /^[A-Za-z_]\w*$/;
const RESOLVE_DEPTH = 3;
const WRITES = new Set(['post', 'patch', 'put']);

/** The text of the constants a request is built with. A variable with more than one visible value stays unknown. */
function constants(scan) {
  const resolver = (depth) => (expression, position) => {
    const name = /^(?:encodeURI(?:Component)?\(\s*)?([A-Za-z_$][\w$]*)\s*\)?$/.exec(expression)?.[1];
    if (!name || depth >= RESOLVE_DEPTH) return null;
    const values = scan.visible(name, position);
    if (values.length !== 1 || values[0].appends) return null;
    const { value } = values[0];
    if (!'\'"`'.includes(scan.text[value])) return null;
    const next = resolver(depth + 1);
    const literal = readLiteral(scan.text, value, next);
    const rest = readConcatenation(scan.text, literal.end, next);
    // A literal that goes on otherwise (a method call, a condition) has another value.
    return /^\s*(?:[;,)\r\n]|$)/.test(scan.code.slice(rest.end, rest.end + 80)) ? literal.value + rest.value : null;
  };
  return resolver(0);
}

/** The text of a string or of a constant between two places; null when a part of it is built at run time. */
function literalText(scan, { start, end }) {
  if (!'\'"`'.includes(scan.text[start])) return scan.resolve(scan.text.slice(start, end), start);
  const literal = readLiteral(scan.text, start, scan.resolve);
  const rest = readConcatenation(scan.text, literal.end, scan.resolve);
  const value = literal.value + rest.value;
  return rest.end < end || value.includes(PLACEHOLDER) || value.includes('{{') ? null : value;
}

// A helper of the site that names what it does with the address and the row it is given: createRow(url, row).
const HELPER = { create: 'post', insert: 'post', update: 'patch', delete: 'delete' };
const helperMethod = (callee) => HELPER[/(?:^|\.)(create|insert|update|delete)[A-Z]\w*$/.exec(callee)?.[1]];

const methodWord = (text) => /(?:^|[._'"`])(get|post|patch|put|delete)['"`]?$/i.exec(text.trim())?.[1].toLowerCase();

/** The call or the object literal that a place is a direct part of, with its parts. */
function holder(scan, start, end) {
  const pair = scan.around(start);
  if (!pair) return null;
  const parts = scan.parts(pair);
  const index = parts.findIndex((part) => part.start <= start && part.end >= end);
  if (index < 0) return null;
  if (pair.kind === '(') {
    const callee = trailingRun(scan.code.slice(Math.max(0, pair.open - 200), pair.open).trimEnd(), /[\w$.\])]/);
    return { call: true, callee, pair, parts, index };
  }
  return pair.kind === '{' ? { call: false, pair, parts, index } : null;
}

const entryOf = (entries, ...names) => entries.find((entry) => names.includes(String(entry.name).toLowerCase()));

/**
 * The names of the body that an expression gives to the request at `origin`, with the later additions to a variable: a list
 * of `{ name, at }`, a name that is built at run time being null. Null when nothing of the body is known.
 */
function bodyNames(scan, part, origin, depth = 0) {
  if (!part || depth > RESOLVE_DEPTH) return null;
  const text = scan.text.slice(part.start, part.end);
  if (text.startsWith('{')) return objectNames(scan, scan.pairAt(part.start));
  const json = /^JSON\.stringify\s*\(/.exec(text);
  if (json) return bodyNames(scan, scan.parts(scan.pairAt(part.start + json[0].length - 1))[0], origin, depth + 1);
  if (!IDENTIFIER.test(text)) return null;
  const given = scan.reaching(text, part.start, origin);
  if (!given.length) return null;
  const names = given.map((item) => {
    const value = scan.trimmed(item.value, scan.expressionEnd(item.value));
    return item.appends ? null : bodyNames(scan, value, origin, depth + 1);
  });
  if (names.every((list) => list === null)) return null;
  return [
    ...names.flatMap((list) => list ?? [{ name: null, at: part.start }]),
    ...laterNames(scan, text, given[0].value, part.start),
  ];
}

/** The names of an object literal; null for a spread and for a name that is built at run time. */
const objectNames = (scan, pair) =>
  scan.entries(pair).map(({ name, at, computed }) => ({ name: computed ? literalText(scan, computed) : name, at }));

/** `data["x_name"] = …` and `data.x_name = …` between two places. A name that is built at run time is null. */
function laterNames(scan, variable, from, to) {
  const pattern = variablePattern(variable, String.raw`(?:\.([A-Za-z_$][\w$]*)|\[)`);
  pattern.lastIndex = from;
  const names = [];
  for (let match = pattern.exec(scan.code); match && match.index < to; match = pattern.exec(scan.code)) {
    const end = match.index + match[0].length;
    const pair = match[1] ? null : scan.pairAt(end - 1);
    if (!/^\s*=(?![=>])/.test(scan.code.slice(pair ? pair.close + 1 : end, (pair ? pair.close + 1 : end) + 80)))
      continue;
    const key = pair && scan.parts(pair)[0];
    names.push({ name: match[1] ?? (key ? literalText(scan, key) : null), at: key?.start ?? match.index });
  }
  return names;
}

function objectRequest(scan, pair) {
  const entries = scan.entries(pair);
  const method = entryOf(entries, 'method', 'type')?.value;
  return {
    method: method && methodWord(scan.text.slice(method.start, method.end)),
    body: entryOf(entries, 'data', 'body')?.value ?? null,
  };
}

/** `send(METHOD, url, body)`, `client.patch(url, body)`, `fetch(url, { method, body })` and `$.ajax({ url, … })`. */
function callRequest(scan, { callee, parts, index }) {
  const texts = parts.map((part) => scan.text.slice(part.start, part.end));
  const named = methodWord(callee.replace(/^.*\./, '.')) ?? texts.map(methodWord).find(Boolean);
  const next = parts.find((_, position) => position > index && !methodWord(texts[position]));
  if (next && scan.text[next.start] === '{') {
    const options = objectRequest(scan, scan.pairAt(next.start));
    if (options.method) return options;
  }
  if (named) return { method: named, body: WRITES.has(named) ? (next ?? null) : null };
  if (!next && /(?:^|\.)fetch$/.test(callee)) return { method: 'get', body: null };
  const helper = helperMethod(callee);
  return { method: helper, body: helper ? (next ?? null) : null, helper: Boolean(helper) };
}

// The calls of the browser and of jQuery that read when they name no method. A wrapper of the site can have another default.
const READS_BY_DEFAULT = /^(?:window\.)?(?:fetch|(?:\$|jQuery)\.ajax)$/;
const READS = /^(?:window\.)?(?:\$|jQuery)\.getJSON$/;
const AJAX = /^(?:window\.)?(?:\$|jQuery)\.ajax$/;
/** Whether options are an object whose entries are all known and name no method. */
function namesNoMethod(scan, { start, end }) {
  const pair = scan.text[start] === '{' ? scan.pairAt(start) : null;
  if (pair?.close !== end - 1) return false;
  const entries = scan.entries(pair);
  return entries.every(({ name }) => name !== null) && !entryOf(entries, 'method', 'type');
}
/** Whether the address at `start` is read because its call names no method: `$.ajax({ url })`, `fetch(url, { headers })`. */
function readsByDefault(scan, start, { call, callee, pair, parts, index }) {
  if (call && index === 0 && READS.test(callee)) return true;
  if (call) return index === 0 && READS_BY_DEFAULT.test(callee) && (!parts[1] || namesNoMethod(scan, parts[1]));
  const outer = holder(scan, pair.open, pair.close + 1);
  const isAddress = isInside(entryOf(scan.entries(pair), 'url')?.value, start);
  return isAddress && outer?.index === 0 && AJAX.test(outer.callee) && namesNoMethod(scan, outer.parts[0]);
}

function requestAt(scan, start, end) {
  const place = holder(scan, start, end);
  if (!place) return null;
  const request = place.call ? callRequest(scan, place) : objectRequest(scan, place.pair);
  return { ...request, readsByDefault: !request.method && readsByDefault(scan, start, place) };
}

/** The variable that the expression after a text is assigned to, with `origin + ` and the like before it. */
function assignedVariable(before) {
  let rest = before.trimEnd();
  while (rest.endsWith('+')) {
    rest = rest.slice(0, -1).trimEnd();
    const term = trailingRun(rest, /[\w$.]/);
    if (!term) return null;
    rest = rest.slice(0, -term.length).trimEnd();
  }
  if (!rest.endsWith('=')) return null;
  const name = trailingRun(rest.slice(0, -1).trimEnd(), /[\w$.]/);
  return IDENTIFIER.test(name) ? name : null;
}

const startOf = ({ start, index }) => (start < 0 ? index : start);

/** Where the text of a request is used: at its own place, or at each use of the variable it is assigned to. */
function uses(scan, expression) {
  const { end } = expression;
  const from = startOf(expression);
  const before = scan.code.slice(Math.max(0, from - 300), from);
  const variable = assignedVariable(before);
  if (!variable) return [requestAt(scan, from, end)];
  const word = variablePattern(variable, String.raw`(?![\w$])(?!\s*(?:=(?!=)|:))`);
  word.lastIndex = end;
  const found = [];
  for (let match = word.exec(scan.code); match; match = word.exec(scan.code)) {
    const gives = ({ value }) => value > from - 300 && value <= from;
    if (scan.reaching(variable, match.index).some(gives))
      found.push(requestAt(scan, match.index, match.index + variable.length));
  }
  return found;
}

const text = (value) => value.replaceAll(/'[^']*'/g, "''");
const GUID = /\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi;

/** The columns of a $filter: what an operator compares, what a function reads, and the PropertyName of a Dataverse function. */
function filterColumns(value) {
  const properties = [...value.matchAll(/PropertyName\s*=\s*'([\w/]+)'/gi)].map(([, name]) => name);
  const plain = text(value).replaceAll(GUID, '0');
  const ranges = new Map(
    [...plain.matchAll(/\/(?:any|all)\(\s*(\w+)\s*:/gi)].map(({ 1: name, index }) => [
      name,
      trailingRun(plain.slice(0, index), /[\w/]/),
    ]),
  );
  const compared = [...plain.matchAll(/(?<![\w/@.⟧])([a-z_][\w/]*)\s+(?:eq|ne|gt|ge|lt|le)(?!\w)/gi)];
  const read = [
    ...plain.matchAll(
      /(?<![\w.])(?:contains|startswith|endswith|year|month|day|hour|minute|second)\(\s*([a-z_][\w/]*)\s*[,)]/gi,
    ),
  ];
  return [...properties, ...[...compared, ...read].map(([, name]) => name)]
    .filter((name) => !/^(?:and|or|not|null|true|false)$/i.test(name))
    .map((name) => {
      const [first, ...rest] = name.split('/');
      return ranges.has(first) ? [ranges.get(first), ...rest].join('/') : name;
    });
}

const listed = (value) => value.split(',').map((item) => item.trim());
const orderColumns = (value) => listed(value).map((item) => item.split(/\s/)[0]);

/** Splits at a separator outside parentheses and quotes. */
function splitOutside(value, separator) {
  const parts = [''];
  let depth = 0,
    quoted = false;
  for (const character of value) {
    if (character === "'") quoted = !quoted;
    if (!quoted && character === '(') depth++;
    if (!quoted && character === ')') depth--;
    if (character === separator && !depth && !quoted) parts.push('');
    else parts[parts.length - 1] += character;
  }
  return parts;
}

/** `{ path, column }` of the names in the query options of a table, `path` being the navigations that lead to the column. */
function optionColumns(name, value, path = []) {
  const named = (columns) =>
    columns.map((column) => {
      const steps = column.split('/');
      return { path: [...path, ...steps.slice(0, -1)], column: steps.at(-1), option: name };
    });
  if (name === '$select') return named(listed(value));
  if (name === '$orderby') return named(orderColumns(value));
  if (name === '$filter') return named(filterColumns(value));
  return name === '$expand' ? splitOutside(value, ',').flatMap((item) => expandColumns(item.trim(), path)) : [];
}

function expandColumns(item, path) {
  const match = /^(\w+)\s*\(([\s\S]*)\)$/.exec(item);
  if (!match) return [];
  return splitOutside(match[2], ';').flatMap((option) => {
    const [name, ...value] = option.trim().split('=');
    return optionColumns(name.trim().toLowerCase(), value.join('='), [...path, match[1]]);
  });
}

/** The columns a FetchXML query names, each with its table. A join needs no listing, so its `from` and `to` are left out. */
function fetchColumns(xml) {
  let tree;
  try {
    tree = parseXmlDocument(concreteFetch(xml), { root: 'fetch' });
  } catch {
    return null;
  }
  const tables = new Map();
  const visit = (node, visitor, owner = null) => {
    const own = ['entity', 'link-entity'].includes(node.name) ? node.attrs : owner;
    visitor(node, own);
    for (const child of node.children ?? []) visit(child, visitor, own);
  };
  visit(tree, (node) => {
    if (node.name === 'link-entity')
      for (const key of [node.attrs.alias, node.attrs.name]) tables.set(key, node.attrs.name);
  });
  const columns = [];
  visit(tree, (node, owner) => {
    const column = { attribute: node.attrs.name, order: node.attrs.attribute, condition: node.attrs.attribute }[
      node.name
    ];
    if (!column || !owner) return;
    const table = node.attrs.entityname ? tables.get(node.attrs.entityname) : owner.name;
    columns.push({ table, column, option: 'fetchXml', attribute: node.name === 'attribute' });
  });
  return columns;
}

/** Whether a whole option, or its name, is built at run time. The rest of a query after FetchXML belongs to its text. */
const hasBuiltOption = (query) =>
  query
    .replace(/(?:^|&)fetchxml=[\s\S]*$/i, '')
    .split('&')
    .some((option) => option.split('=')[0].includes(PLACEHOLDER));

/** The columns of one option of a query; what cannot be read of it is added to `reasons`. */
function readOption(name, value, reasons) {
  if (name === 'fetchxml') {
    const found = fetchColumns(value);
    if (!found) reasons.add('fetchxml-built-at-run-time');
    return found ?? [];
  }
  const isBuilt = /^\$(?:select|orderby|expand)$/.test(name) && value.includes(PLACEHOLDER);
  if (isBuilt || (name === '$filter' && filterBuilt(value))) reasons.add('query-built-at-run-time');
  return optionColumns(name, value);
}

function queryColumns(query, reasons) {
  const options = splitQuery(query).map(({ name, value }) => [name.toLowerCase(), decodeQueryValue(value)]);
  if (hasBuiltOption(query)) reasons.add('query-built-at-run-time');
  // After $apply a name can be an alias of the query's own, which no list holds.
  const isApplied = options.some(([name]) => name === '$apply');
  if (isApplied) reasons.add('apply-not-checked');
  return options
    .filter(([name]) => !isApplied || name !== '$orderby')
    .flatMap(([name, value]) => readOption(name, value, reasons));
}

// A value that a filter compares with is always built at run time; a name or a whole condition is what cannot be read.
const filterBuilt = (value) =>
  text(value)
    .replaceAll(/\b(?:eq|ne|gt|ge|lt|le)\s+⟦dyn⟧/gi, '')
    .replaceAll(/⟦dyn⟧(?=[\w-])|(?<=[\w-])⟦dyn⟧/g, PLACEHOLDER)
    .includes(PLACEHOLDER);

const literal = ({ column, path = [] }) => COLUMN.test(column) && path.every((step) => COLUMN.test(step));

/** The names a body sends as columns. Control information (`@odata.id`) is none. */
function sentColumns(names, reasons) {
  if (names.some(({ name }) => name === null)) reasons.add('body-built-at-run-time');
  return names
    .filter(({ name }) => name && !name.startsWith('@'))
    .map(({ name, at }) => ({ column: name.replace(/@odata\.bind$/, ''), bind: name.endsWith('@odata.bind'), at }))
    .filter(literal);
}

/** `PUT /_api/<set>(<key>)/<column>` and `…/<navigation>/$ref`: the path itself names what is written. */
function pathColumn(request, segment, reference) {
  if (segment && COLUMN.test(segment)) request.sent.push({ column: segment, reference });
  else request.reasons.add('path-built-at-run-time');
}

function addSent(scan, request, { shape, pathText, found, methods }) {
  const writes = found.filter(({ method }) => WRITES.has(method));
  if (/^entity\/navigation(?:\(key\))?\/\$ref$/.test(shape)) {
    if (writes.length) pathColumn(request, /\)\/([^/(]+)(?:\([^)]*\))?\/\$ref$/.exec(pathText)?.[1], true);
  } else if (shape === 'entity/property-or-navigation') {
    if (methods.includes('put')) pathColumn(request, pathText.split('/').at(-1), false);
    else request.reasons.add('route-not-checked');
  } else if (shape.startsWith('other:') || shape.endsWith('/$value')) request.reasons.add('route-not-checked');
  else for (const write of writes) addBody(scan, request, write);
}

function addBody(scan, request, { body, helper }) {
  // What only another branch adds is not sent by this request.
  const sent = bodyNames(scan, body, request.index)?.filter(({ at }) => !scan.excludes(at, request.index));
  // The object after the address of a helper can also hold its options, which have no underscore.
  const row = sent && (!helper || sent.some(({ name }) => name?.includes('_')));
  if (row) request.sent.push(...sentColumns(sent, request.reasons));
  else request.reasons.add(sent ? 'method-not-known' : 'body-built-at-run-time');
}

// The address of a named host: whether it is this site cannot be told from the source.
const ABSOLUTE = /^(?:https?:)?\/\/[\w.-]+(?::\d+)?$/i;

function readRequest(scan, expression) {
  const [pathText, given = ''] = expression.url.split(/\?([\s\S]*)/);
  const query = given.replaceAll(/(^|&)%24(?=\w+=)/g, '$1$$');
  const { entitySet, shape } = routeShape(pathText.endsWith('/') ? pathText.slice(0, -1) : pathText);
  const reasons = new Set();
  const name = /^\/_api\/([^/(?]*)/.exec(pathText)?.[1] ?? '';
  const isAbsolute = ABSOLUTE.test(expression.prefix);
  if (isAbsolute) reasons.add('absolute-address');
  const built = isAbsolute || !entitySet || name.includes(PLACEHOLDER) || !COLUMN.test(name);
  const request = {
    from: startOf(expression),
    index: expression.index,
    end: expression.end,
    entitySet: built ? null : entitySet,
    reasons,
    sent: [],
  };
  if (built) return { ...request, columns: [], methods: [] };
  const found = uses(scan, expression).filter(Boolean);
  const methods = [...new Set(found.map(({ method }) => method).filter(Boolean))];
  if (!methods.length && !query) reasons.add('method-not-known');
  addSent(scan, request, { shape, pathText, found, methods });
  return {
    ...request,
    methods,
    // Only named with a finding: what is checked goes by the methods that the code states.
    readsByDefault: found.some((use) => use.readsByDefault),
    columns: queryColumns(query, reasons).filter(literal),
    selectLess: selectLess(found, shape, query),
  };
}

// A read of a table or a row that names no columns reads the listed ones. A part built at run time could name some.
const selectLess = (found, shape, query) =>
  found.length > 0 &&
  found.every(({ method }) => method === 'get') &&
  ['collection', 'entity'].includes(shape) &&
  !/(?:\$select|\$apply|fetchxml)=/i.test(query) &&
  !query.replaceAll(/=[^&]*/g, '').includes(PLACEHOLDER);

// The address of a record in a body or a link names a row and asks for nothing.
const ROW_ADDRESS = /@odata\.(?:id|bind)["'`\]\s]*[:=][^,;\n]*$/;

// Two rules read the requests of the same source.
const requestsOfUnit = new WeakMap();

/** The requests of one source of page code. Null for a source without any. */
export function pageRequests(unit) {
  if (!requestsOfUnit.has(unit)) requestsOfUnit.set(unit, readRequests(unit));
  return requestsOfUnit.get(unit);
}

function readRequests(unit) {
  if (!unit.text.includes('/_api/')) return null;
  const scan = new ScriptScan(unit.text, unit.kind);
  scan.resolve = constants(scan);
  return extractApiExpressions(scan.text, { resolve: scan.resolve, anyTable: true })
    .filter(
      ({ index, url }) => !ROW_ADDRESS.test(scan.text.slice(Math.max(0, index - 300), index)) && !SERVICE.test(url),
    )
    .map((expression) => {
      const sentTo = textTarget(scan, startOf(expression));
      return sentTo ? { sentTo } : readRequest(scan, expression);
    });
}

// The addresses that start a flow: the portal's own route for one, and the services that host an HTTP trigger.
const FLOW_ADDRESSES = [
  /^(?:(?:https?:)?\/\/[^/?#]+)?\/_api\/cloudflow\//i,
  /^https:\/\/[\w.-]+\.logic\.azure\.(?:com|us|cn)(?::\d+)?\/\S*\/triggers\//i,
  /^https:\/\/[\w.-]+\.(?:powerplatform|flow\.microsoft)\.com(?::\d+)?\/\S*\/triggers\//i,
];
// Routes that can go on to the Web API with what they receive.
const PASSES_ON = /^(?:(?:https?:)?\/\/[^/?#]+)?\/_api\/(?:serverlogics|\$batch)\b/i;
// Calls that only turn their argument into the text that is sent.
const SERIALIZER = /^(?:JSON\.stringify|String|encodeURI|encodeURIComponent)$/;

/** Whether the text of a part is, or is a constant that holds, the address of a flow. */
function isFlowAddress(scan, part) {
  if (!part) return false;
  const quoted = '\'"`'.includes(scan.text[part.start]);
  const value = quoted
    ? readLiteral(scan.text, part.start, scan.resolve).value
    : scan.resolve(scan.text.slice(part.start, part.end), part.start);
  return typeof value === 'string' && FLOW_ADDRESSES.some((address) => address.test(value.trim()));
}

/** Whether a part is an address that is known in full and does nothing with the Web API addresses it is sent. */
function isOtherAddress(scan, part) {
  const value = part && literalText(scan, part);
  return typeof value === 'string' && /^(?:\/|https?:\/\/)/i.test(value) && !PASSES_ON.test(value);
}

const objectAddress = (scan, pair) => entryOf(scan.entries(pair), 'url')?.value;
const isInside = (part, position) => Boolean(part) && part.start <= position && part.end >= position;

/** What one of the arguments of a call, other than the one around `position`, sends to: 'flow', 'data' or null. */
function callTarget(scan, pair, position, isBody) {
  const parts = scan.parts(pair);
  const isFlow = parts.some((part) => {
    if (scan.text[part.start] === '{') return isFlowAddress(scan, objectAddress(scan, scan.pairAt(part.start)));
    return !isInside(part, position) && isFlowAddress(scan, part);
  });
  if (isFlow) return 'flow';
  return isBody && !isInside(parts[0], position) && isOtherAddress(scan, parts[0]) ? 'data' : null;
}

/** Whether a function starts between two places: its code runs on its own, whatever call it stands in. */
const startsFunction = (scan, from, to) => /=>|\bfunction\b/.test(scan.code.slice(from, to));
const holdsVariable = (scan, from) => assignedVariable(scan.code.slice(Math.max(0, from - 300), from)) !== null;

/** The target of several uses of one text: null without any, or when one of them is not known. */
export function commonTarget(targets) {
  if (!targets.length || targets.includes(null)) return null;
  return targets.every((target) => target === 'flow') ? 'flow' : 'data';
}

// What a bracket pair around a text says of it: `{ target }` when that decides where the text goes, null when it cannot be
// told, else `{ isBody }`, whether the text lies in the body of the object.
function objectStep(scan, pair, position) {
  const entries = scan.entries(pair);
  const address = entryOf(entries, 'url')?.value;
  if (isFlowAddress(scan, address)) return { target: isInside(address, position) ? null : 'flow' };
  const isBody = isInside(entryOf(entries, 'data', 'body')?.value, position);
  return isBody && isOtherAddress(scan, address) ? { target: 'data' } : { isBody };
}
function callStep(scan, pair, position, isBody) {
  const callee = trailingRun(scan.code.slice(Math.max(0, pair.open - 200), pair.open).trimEnd(), /[\w$.]/);
  return SERIALIZER.test(callee) ? { isBody } : { target: callTarget(scan, pair, position, isBody) };
}
function pairStep(scan, pair, { position, from, isBody }) {
  if (startsFunction(scan, pair.open, from)) return { target: null };
  if (pair.kind === '(') return callStep(scan, pair, position, isBody);
  if (pair.kind !== '{') return { isBody };
  return scan.parameters(pair) === null ? objectStep(scan, pair, position) : { target: null };
}

/**
 * Where a text goes that is only part of what is sent: 'flow' as an argument or a body beside the address of a flow, 'data'
 * in the body of a request to another address, itself or through a variable whose every use is one. Null when that is not
 * proven.
 */
function dataTarget(scan, position, depth = 0) {
  let from = position,
    isBody = false;
  for (let pair = scan.around(position); pair; pair = pair.parent) {
    const step = pairStep(scan, pair, { position, from, isBody });
    if (step.target !== undefined) return step.target;
    isBody = step.isBody;
    from = pair.open;
    if (holdsVariable(scan, from)) break;
  }
  const variable = assignedVariable(scan.code.slice(Math.max(0, from - 300), from));
  return variable && depth < RESOLVE_DEPTH ? variableTarget(scan, variable, from, depth) : null;
}

function variableTarget(scan, variable, from, depth) {
  const word = variablePattern(variable, String.raw`(?![\w$])`);
  const uses = [...scan.code.matchAll(word)].filter(
    ({ index }) => !/^\s*(?:=(?![=>])|\.[\w$]+\s*=(?![=>]))/.test(scan.code.slice(index + variable.length)),
  );
  return commonTarget(uses.map(({ index }) => (index > from ? dataTarget(scan, index, depth + 1) : null)));
}

/** dataTarget for the text or the name at a place of any script. */
export function textTarget(scan, position) {
  scan.resolve ??= constants(scan);
  return dataTarget(scan, position);
}

// Routes of the portal below /_api that are no tables.
const SERVICE = /^\/_api\/(?:cloudflow|serverlogics|search|\$batch)\b/i;
