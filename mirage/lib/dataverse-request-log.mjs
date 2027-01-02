// The newest requests of the Dataverse listener: what each one asked for, for a client that polls the log and for the view
// of repeated requests. An entry never holds a header, a body or a credential. Literal values of a query stay out of it
// too, unless the trace level is full: a query is then written as the input of a trace is (audit-log.mjs).
import { createHash } from 'node:crypto';
import { auditQuery, auditText } from './audit-log.mjs';
import { parseDataverseRoute } from './dataverse-odata.mjs';
import { WINDOW_MS } from './dataverse-limits.mjs';

// Bounds the text of all entries together: a batch of 1,000 long queries counts as what it holds, not as one entry.
const MAX_CHARACTERS = 16 * 1024 * 1024;
const MAX_QUERY = 4000;
const MAX_PATH = 600;
const HIDDEN = '?';

// A cut text ends with a hash of the whole, so two long queries that begin alike stay two.
function bounded(text, limit) {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…${createHash('sha256').update(text).digest('hex').slice(0, 12)}`;
}

// The tokens of an OData expression, each tried in this order where the one before it ends. A text in single quotes that is
// not closed runs to the end.
const ODATA_TOKENS = {
  space: /\s+/uy,
  text: /'[^']*(?:''[^']*)*'?/uy,
  guid: /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/iuy,
  word: /[$@]?[\p{L}_][\p{L}\p{N}_.]*/iuy,
  number: /-?\p{N}[\p{L}\p{N}_.:+-]*/iuy,
  mark: /[(),:;/=*[\]$&]/uy,
  other: /[^]/uy,
};
// A text in double quotes, up to its end or to a backslash that escapes nothing.
const DOUBLE_QUOTED = /"(?:[^"\\]|\\.)*("?)/uy;

const matchAt = (pattern, text, index) => {
  pattern.lastIndex = index;
  return pattern.exec(text);
};

/** The tokens of an expression as `{ kind, token, end }`. */
function* odataTokens(expression) {
  // Every double quote before this place was escaped in a text that has no end, so none of them starts a text.
  let unclosedUntil = 0;
  const quotedEnd = (index) => {
    if (expression[index] !== '"' || index < unclosedUntil) return null;
    const [text, closing] = matchAt(DOUBLE_QUOTED, expression, index);
    const end = index + text.length;
    if (closing || end === expression.length) return end;
    unclosedUntil = end;
    return null;
  };
  for (let index = 0; index < expression.length;) {
    const start = index;
    let kind = 'text';
    let end = quotedEnd(start);
    if (end === null) {
      kind = Object.keys(ODATA_TOKENS).find((name) => matchAt(ODATA_TOKENS[name], expression, start));
      end = ODATA_TOKENS[kind].lastIndex;
    }
    index = end;
    yield { kind, token: expression.slice(start, end), end };
  }
}
const COMPARISONS = new Set(['eq', 'ne', 'gt', 'ge', 'lt', 'le', 'has']);
const CONNECTORS = new Set(['and', 'or', 'not', 'add', 'sub', 'mul', 'div', 'mod', 'asc', 'desc', 'in', 'with', 'as']);
const isStructure = (word) => COMPARISONS.has(word) || CONNECTORS.has(word);
const COLUMN_ARGUMENT = /PropertyName\s*=\s*$/i;
const COLUMN_TEXT = /^'\w{1,128}'$/;
// The transformations of $apply: every argument of theirs names columns.
const TRANSFORMATIONS =
  /^(?:aggregate|groupby|rollup|compute|filter|orderby|expand|(?:top|bottom)(?:count|sum|percent))$/;
const EXPRESSIONS = new Set(['filter', 'select', 'orderby', 'expand', 'apply', 'compute']);
const EQUALS_NEXT = /\s*=/y;

// What a bare word stands for at a place of an expression.
const NAME = 'name'; // A column, a table or a parameter.
const VALUE = 'value'; // A value, up to the end of its comparison or argument: Smith, John without quotes is one value.
const AFTER = 'after'; // The rest of a literal or of a closed parenthesis, up to the next mark.

/**
 * Follows the places of an expression, token by token. In parentheses, `list` says that a comma leads to another value,
 * as after the first argument of a function. `pairs` is the mark between name=value pairs: the comma of named arguments
 * or the semicolon of the options of $expand. `next` is the place where the next operand starts.
 */
class Places {
  place = NAME;
  /** @type {{ list: boolean, pairs: string | null, next: string }} */
  #scope = { list: false, pairs: null, next: NAME };
  #outer = [];
  #last = '';

  /** Whether the word is shown: null and a called function everywhere, a name only where no value belongs. */
  shows(word, called, assigned) {
    if (word === 'null' || called) return true;
    if (assigned && this.#last !== '' && this.#last === this.#scope.pairs) return true;
    return this.place === NAME && word !== 'true' && word !== 'false';
  }

  word(word) {
    if (COMPARISONS.has(word)) this.place = VALUE;
    else if (word === 'and' || word === 'or') this.place = this.#scope.next;
    else if (isStructure(word)) this.place = this.place === VALUE && this.#last !== ')' ? VALUE : this.#scope.next;
    else if (this.place === AFTER) this.place = NAME;
    this.#last = word;
  }

  /** A hidden text, number or word. */
  literal() {
    if (this.place !== VALUE) this.place = AFTER;
    this.#last = '';
  }

  mark(mark, called) {
    if (mark === '(' || mark === '[') this.#open(mark, called);
    else if (mark === ')' || mark === ']') this.#close();
    else if (mark === ',') this.#comma();
    else if (mark === '=') this.#assign();
    else if (mark === ';' && this.#scope.pairs === ';') this.place = VALUE;
    else if (this.place !== VALUE || (mark === '/' && this.#last === ')')) this.place = this.#scope.next;
    this.#last = mark;
  }

  #open(mark, called) {
    this.#outer.push([this.#scope, this.place]);
    const isTransformation = called && TRANSFORMATIONS.test(this.#last);
    const isValue = !isTransformation && (this.place === VALUE || this.#last === 'in');
    this.place = isValue ? VALUE : NAME;
    this.#scope = { list: isValue || (called && !isTransformation), pairs: null, next: this.place };
  }

  #close() {
    const { list, next } = this.#scope;
    const [scope, place] = this.#outer.pop() ?? [this.#scope, this.place];
    this.#scope = scope;
    this.place = place === VALUE || (list && next === VALUE) ? VALUE : AFTER;
  }

  #comma() {
    if (this.#scope.list) this.#scope.next = this.place = VALUE;
    else if (this.place !== VALUE) this.place = NAME;
  }

  #assign() {
    const option = this.#outer.length && this.#last.startsWith('$') ? this.#last.slice(1) : null;
    if (option === null) {
      this.#scope.pairs ??= ',';
      this.place = VALUE;
    } else {
      // An option of $expand, up to the next semicolon.
      this.#scope.list = false;
      this.#scope.pairs = ';';
      this.#scope.next = this.place = EXPRESSIONS.has(option) ? NAME : VALUE;
    }
  }
}

// An OData expression with ? for each literal value. A word where a value belongs is hidden as well: a text whose quotes
// were left out is no column name.
function hideValues(expression) {
  const places = new Places();
  let out = '';
  let isCalled = false;
  for (const { kind, token, end } of odataTokens(expression)) {
    if (kind === 'space') {
      out += ' ';
      continue;
    }
    if (kind === 'mark') {
      out += token;
      places.mark(token, isCalled);
      isCalled = false;
      continue;
    }
    const word = kind === 'word' ? token.toLowerCase() : null;
    isCalled = word !== null && !isStructure(word) && expression[end] === '(';
    if (word && (isStructure(word) || places.shows(word, isCalled, matchAt(EQUALS_NEXT, expression, end) !== null))) {
      out += token;
      places.word(word);
      continue;
    }
    out += kind === 'text' && COLUMN_TEXT.test(token) && COLUMN_ARGUMENT.test(out.slice(-40)) ? token : HIDDEN;
    places.literal();
  }
  // Every white space of the expression is one space by now.
  return out.replace(/\?(?: ?,? ?\?)+/g, HIDDEN);
}

// The FetchXML attributes that name tables, columns and operators. Every other one can hold a value of a row.
const FETCH_ATTRIBUTES = new Set(
  'name alias from to link-type intersect visible operator attribute entityname aggregate groupby dategrouping distinct descending type count top mapping version output-format no-lock returntotalrecordcount valueof column latematerialize useraworderby datasource uitype'.split(
    ' ',
  ),
);
// A name starts only where no other name character stands before it, so a long text without = is read once.
const FETCH_ATTRIBUTE = /(?<![\w:.-])([\w:.-]+)\s*=\s*(?:"([^"]*)"?|'([^']*)'?)/g;
const PLAIN_ATTRIBUTE = /^[\w.:,-]{0,128}$/;

function hideTag(tag) {
  const name = /^<\/?[\w-]+/.exec(tag)?.[0];
  if (!name) return HIDDEN;
  let out = name;
  for (const [, attribute, quoted, single] of tag.slice(name.length).matchAll(FETCH_ATTRIBUTE)) {
    const value = quoted ?? single;
    const known = FETCH_ATTRIBUTES.has(attribute.toLowerCase());
    out += ` ${known || PLAIN_ATTRIBUTE.test(attribute) ? attribute : HIDDEN}="${known && PLAIN_ATTRIBUTE.test(value) ? value : HIDDEN}"`;
  }
  return `${out}${tag.endsWith('/>') ? '/>' : '>'}`;
}
const endAfter = (text, mark, from) => {
  const found = text.indexOf(mark, from);
  return found < 0 ? text.length : found + mark.length;
};
// A > inside a quoted value does not end the tag.
function fetchTagEnd(xml, start) {
  const marks = /["'>]/g;
  marks.lastIndex = start + 1;
  for (let found = marks.exec(xml); found; found = marks.exec(xml)) {
    if (found[0] === '>') return marks.lastIndex;
    marks.lastIndex = endAfter(xml, found[0], marks.lastIndex);
  }
  return xml.length;
}
/** Where the comment, CDATA section, tag or text that starts at `start` ends; one that is not closed runs to the end. */
function fetchTokenEnd(xml, start) {
  if (xml.startsWith('<!--', start)) return endAfter(xml, '-->', start + 4);
  if (xml.startsWith('<![CDATA[', start)) return endAfter(xml, ']]>', start + 9);
  if (xml[start] === '<') return fetchTagEnd(xml, start);
  const next = xml.indexOf('<', start);
  return next < 0 ? xml.length : next;
}
function hideFetchValues(xml) {
  let out = '';
  let end = 0;
  while (end < xml.length) {
    const start = end;
    end = fetchTokenEnd(xml, start);
    const token = xml.slice(start, end);
    if (token.startsWith('<!--')) continue;
    if (token.startsWith('<') && !token.startsWith('<![')) out += hideTag(token);
    else if (token.trim()) out += HIDDEN;
  }
  return out.replace(/(?:<value(?: [^<>]*)?>\?<\/value>){2,}/g, '<value>?</value>');
}

const PLAIN_OPTIONS = {
  top: /^\d{1,9}$/,
  count: /^(?:true|false)$/i,
  format: /^(?:json|xml|application\/(?:json|xml)[\w;=. -]{0,80})$/i,
  savedquery: /^[0-9a-f-]{36}$/i,
  userquery: /^[0-9a-f-]{36}$/i,
};
function hideOption(name, value) {
  const option = name.toLowerCase().replace(/^\$/, '');
  if (EXPRESSIONS.has(option)) return hideValues(value);
  if (option === 'fetchxml') return hideFetchValues(value);
  return Object.hasOwn(PLAIN_OPTIONS, option) && PLAIN_OPTIONS[option].test(value) ? value : HIDDEN;
}
const NAMED_OPTION = /^[$@]?[\w.-]{1,100}$/;

function decoded(text) {
  try {
    return decodeURIComponent(text.replaceAll('+', ' '));
  } catch {
    return text;
  }
}
/** The query of a request with ? for each literal value: tables, columns, operators and options stay. */
function maskedQuery(search) {
  const pairs = String(search ?? '')
    .replace(/^\?/, '')
    .split('&')
    .filter(Boolean);
  return pairs
    .map((pair) => {
      const equals = pair.indexOf('=');
      const name = equals < 0 ? '' : decoded(pair.slice(0, equals));
      return NAMED_OPTION.test(name) ? `${name}=${hideOption(name, decoded(pair.slice(equals + 1)))}` : HIDDEN;
    })
    .join('&');
}
/** The query as the inputs of a full trace show it: values stay, credentials do not. */
const shownQuery = (search) =>
  Object.entries(auditQuery(new URLSearchParams(search)))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');

/** What the log and the spans tell of a query; null when the request has none. */
export function requestQuery(search, { full = false } = {}) {
  if (!search || search === '?') return null;
  return bounded(auditText(full ? shownQuery(search) : maskedQuery(search)), MAX_QUERY);
}

/** requestQuery of a URL, absolute or not. */
export const urlQuery = (url, options) => {
  const query = String(url ?? '').indexOf('?');
  return query < 0 ? null : requestQuery(String(url).slice(query).split('#', 1)[0], options);
};

/** Whether the trace level lets literal values be stored. */
export const storesValues = (traces) => traces?.enabled === true && traces.settings?.().level === 'full';

// Keys and parameters in a path: accounts(<id>) and accounts(name='Contoso') are requests of one shape.
const maskedPath = (path) => bounded(hideValues(decoded(path)), MAX_PATH);

// The function or action that a path calls. A single segment is one only when the organization has an operation of that name.
function operationOf(path, isOperation) {
  const route = parseDataverseRoute(path);
  const candidate = route?.candidate?.name;
  const name = ['function', 'boundFunction', 'boundAction'].includes(route?.kind)
    ? route.name
    : candidate && isOperation(candidate) && candidate;
  return name ? bounded(name, 200) : null;
}

const splitUrl = (url, base) => {
  const target = String(url ?? '');
  // A Content-ID reference ($1/name) names no path of its own.
  if (!target.startsWith('$') && base && URL.canParse(target, base)) {
    const { pathname, search } = new URL(target, base);
    return { path: pathname, search };
  }
  const query = target.indexOf('?');
  return query < 0 ? { path: target, search: '' } : { path: target.slice(0, query), search: target.slice(query) };
};
/** The address that a request of a batch names, without its query, and the function or action it calls. */
export function batchTarget(url, base, isOperation) {
  const { path } = splitUrl(url, base);
  return { path, operation: operationOf(path, isOperation) };
}
const pathText = (path) => bounded(auditText(path), MAX_PATH);

/** One request as the log keeps it, with its shape: the same request with other values has the same one. */
function describe({ method, path, search }, { full, isOperation }) {
  const query = requestQuery(search, { full });
  const operation = operationOf(path, isOperation);
  return {
    shown: { method, path: pathText(path), query, ...(operation ? { operation } : {}) },
    shape: { method, path: maskedPath(path), query: full ? requestQuery(search) : query },
  };
}
const shapeText = ({ method, path, query }) => `${method} ${path}` + (query ? `?${query}` : '');

function batchShape(shapes) {
  const counts = new Map();
  for (const shape of shapes) counts.set(shapeText(shape), (counts.get(shapeText(shape)) ?? 0) + 1);
  return [...counts].map(([request, count]) => ({ request, count })).sort((a, b) => (a.request < b.request ? -1 : 1));
}

/** The requests of a parsed $batch, change sets included, in the order of the batch. */
export const batchRequests = ({ parts }) =>
  parts.flatMap((part) => part.requests ?? [part]).map(({ method, url }) => ({ method, url }));

const sizeOf = (entry) =>
  400 +
  entry.path.length +
  (entry.query?.length ?? 0) +
  (entry.parts ?? []).reduce((sum, part) => sum + 100 + part.path.length + (part.query?.length ?? 0), 0);

/**
 * size: the entries to keep (dataverse.requestLogSize); clock: the clock of the times and of service protection; traces():
 * the trace store, whose level decides whether an entry shows literal values.
 */
export function createRequestLog({ size = 5000, clock = Date.now, traces = () => null } = {}) {
  let records = [];
  let first = 0;
  let characters = 0;
  let failed = 0;
  // The latest end among the entries that are gone; -Infinity while none is.
  let droppedUntil = -Infinity;

  function drop() {
    const record = records[first];
    records[first++] = undefined;
    characters -= record.size;
    if (record.entry.status >= 400) failed -= 1;
    droppedUntil = Math.max(droppedUntil, record.end);
    if (first > 1024 && first * 2 > records.length) {
      records = records.slice(first);
      first = 0;
    }
  }
  const kept = () => (first ? records.slice(first) : records);
  const lower = (value) => (value == null ? null : String(value).toLowerCase());
  const selected = ({ since = null, appId = null }) =>
    kept().filter(
      (record) =>
        (since === null || record.end >= since) && (appId === null || lower(record.entry.appId) === lower(appId)),
    );

  return {
    /**
     * Adds a finished request. search: its query as sent; parts: batchRequests, with base, the address that they resolve
     * against; failedItems (kept as given): how many items of a batch failed; dataPlane: false for sign-in and the other endpoints, whose parameters are never shown; admitted: whether
     * service protection counted it.
     */
    add({
      at,
      ms,
      method,
      path,
      search = '',
      operation = null,
      isOperation = () => false,
      parts = null,
      base = null,
      dataPlane = false,
      admitted = false,
      ...facts
    }) {
      const options = { full: dataPlane && storesValues(traces()), isOperation };
      const own = describe({ method, path, search }, options);
      const inner = parts?.map((part) => describe({ method: part.method, ...splitUrl(part.url, base) }, options));
      const entry = {
        at,
        ...own.shown,
        ...(operation ? { operation: bounded(auditText(operation), 200) } : {}),
        ...(inner ? { parts: inner.map(({ shown }) => shown) } : {}),
        ms,
        ...facts,
      };
      const shape = {
        ...own.shape,
        ...(entry.operation ? { operation: entry.operation } : {}),
        ...(inner ? { parts: batchShape(inner.map((part) => part.shape)) } : {}),
      };
      const key = createHash('sha256').update(JSON.stringify(shape)).digest('hex').slice(0, 16);
      const record = { entry, shape, key, admitted, end: at + ms, size: sizeOf(entry) + JSON.stringify(shape).length };
      records.push(record);
      characters += record.size;
      if (entry.status >= 400) failed += 1;
      while (records.length - first > size || (characters > MAX_CHARACTERS && records.length - first > 1)) drop();
    },

    entries: () => kept().map(({ entry }) => ({ ...entry })),
    counts: () => ({ retained: records.length - first, failed }),

    /**
     * The entries that ended at or after `since`, oldest first. `until` is the `since` of the next read; `complete` is false
     * when the log no longer holds every one of them.
     */
    read({ since = null, appId = null } = {}) {
      return {
        requests: selected({ since, appId }).map(({ entry }) => ({ ...entry })),
        until: clock(),
        complete: since === null ? droppedUntil === -Infinity : droppedUntil < since,
        limit: size,
      };
    },

    /**
     * The requests of the last 300 seconds by application and shape, most frequent first. requestLimit: the request limit of
     * service protection, or null. It applies to each user, so a share is that of the user with the most requests.
     */
    groups({ appId = null, requestLimit = null } = {}) {
      const now = clock();
      const from = now - WINDOW_MS;
      const groups = new Map();
      const applications = new Map();
      const tally = (map, key, facts, { entry, admitted }) => {
        const group = map.get(key) ?? { ...facts, count: 0, failed: 0, admitted: 0, users: new Map(), lastAt: 0 };
        map.set(key, group);
        group.count += 1;
        if (entry.status >= 400) group.failed += 1;
        if (entry.failedItems) group.failedItems = (group.failedItems ?? 0) + entry.failedItems;
        if (admitted) {
          group.admitted += 1;
          group.users.set(entry.userId, (group.users.get(entry.userId) ?? 0) + 1);
        }
        group.lastAt = Math.max(group.lastAt, entry.at);
      };
      for (const record of selected({ appId })) {
        if (record.entry.at <= from) continue;
        const app = record.entry.appId ?? null;
        tally(applications, app, { appId: app }, record);
        tally(groups, `${app} ${record.key}`, { appId: app, shape: record.key, ...record.shape }, record);
      }
      const listed = (map) =>
        [...map.values()]
          .map(({ users, admitted, ...group }) => {
            const busiest = Math.max(0, ...users.values());
            return {
              ...group,
              countedRequests: admitted,
              busiestUserRequests: busiest,
              limitShare: requestLimit ? busiest / requestLimit : null,
            };
          })
          .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt);
      return {
        windowSeconds: WINDOW_MS / 1000,
        from,
        until: now,
        complete: droppedUntil < from,
        requestLimit,
        applications: listed(applications),
        groups: listed(groups),
      };
    },
  };
}
