import { dataverseJson } from './dataverse-json-response.mjs';
import { decodeTrackedToken } from './dataverse-odata.mjs';

// Answers of repeated record reads (dataverse.readCache). An answer is kept for one state of the organization: every commit,
// source reload and change of an operation mode drops all of them. It is used for the same request of the same caller only.
// What an answer can follow besides that state is not kept:
// - a query that names the current time, a stored view, a change token or an option that is not listed here;
// - a read that said so while it ran (store.noteOutsideRead): a plug-in step, a table provider, Now() in a column, a row with a
//   time to live, a record filter, a finding for the user;
// - a read beside which a transaction was open, because a transaction changes the state before it commits. An answer kept
//   earlier still answers beside one: it holds the committed rows, as the service answers while a write runs.
// Authentication, the service protection limits and everything else a request passes come before this step, also for a kept
// answer.
const LARGEST_ANSWER = 4 * 1024 * 1024;
const LARGEST_CACHE = 64 * 1024 * 1024;
const MOST_ANSWERS = 5000;
// The key, the headers and the entry itself, beside the text.
const ENTRY_BYTES = 1024;
// A clock that moved against the computer's own running time by more than this was set.
const CLOCK_SET_MS = 1000;

const READ_KINDS = new Set(['collection', 'entity']);
const OPTIONS = new Set(['$select', '$filter', '$expand', '$orderby', '$top', '$count', '$apply', '$skiptoken']);
const FETCH = /^fetchxml$/i;
// Headers that no part of an answer follows, or that are written after it (the ids, compression).
const HEADERS_WITHOUT_EFFECT = new Set([
  'accept-encoding',
  'authorization',
  'connection',
  'request-id',
  'traceparent',
  'tracestate',
  'user-agent',
  'x-ms-client-request-id',
  'x-ms-correlation-request-id',
  'x-trace-id',
]);
const TRACE_HEADERS = 'x-sim-';

const FULL_TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?/gi;
// A time without its day is a time of today, and so is a duration or 5.1 (the fifth month) given to a query function.
const TIME_OF_TODAY = /\d:\d|PT\d|['"]\s*\d{1,2}\.\d{1,2}\s*['"]/i;
const CURRENT_TIME = /\bnow\s*\(/i;
const QUERY_FUNCTION = /Microsoft\.Dynamics\.CRM\.(\w+)/gi;
const TIMELESS_FUNCTIONS = new Set(
  [
    ['Above', 'AboveOrEqual', 'Under', 'UnderOrEqual', 'NotUnder', 'Between', 'NotBetween', 'In', 'NotIn'],
    ['ContainValues', 'DoesNotContainValues', 'EqualUserId', 'NotEqualUserId', 'EqualUserTeams'],
    ['EqualUserOrUserTeams', 'EqualBusinessId', 'NotEqualBusinessId'],
  ]
    .flat()
    .map((name) => name.toLowerCase()),
);
const TIMELESS_OPERATORS = new Set(
  [
    'eq ne neq gt ge lt le like not-like in not-in between not-between null not-null begins-with not-begin-with ends-with',
    'not-end-with contain-values not-contain-values eq-userid ne-userid eq-userteams eq-useroruserteams eq-businessid',
    'ne-businessid above eq-or-above under eq-or-under not-under',
  ].flatMap((names) => names.split(' ')),
);

const withoutDays = (text) => TIME_OF_TODAY.test(text.replace(FULL_TIME, ''));

/** Whether an OData option (or a parameter alias) reads the same at any time. */
function isTimelessOData(text) {
  if (CURRENT_TIME.test(text) || withoutDays(text)) return false;
  return [...text.matchAll(QUERY_FUNCTION)].every(([, name]) => TIMELESS_FUNCTIONS.has(name.toLowerCase()));
}
/** The same for FetchXML: each operator is written plainly and is one that takes no time. */
function isTimelessFetch(xml) {
  if (/&#|<!/.test(xml) || withoutDays(xml)) return false;
  const operators = [...xml.matchAll(/\boperator\s*=\s*(["'])([^"']*)\1/gi)];
  if (operators.length !== (xml.match(/operator/gi) ?? []).length) return false;
  return operators.every(([, , name]) => TIMELESS_OPERATORS.has(name));
}

function isKeptOption(name, value) {
  if (FETCH.test(name)) return isTimelessFetch(value);
  if (name === '$skiptoken') return !decodeTrackedToken(value);
  return (OPTIONS.has(name) || name.startsWith('@')) && isTimelessOData(value);
}

/** Whether the answer of a request may be kept, by what the request says. */
function mayKeep({ method, route, url, headers, embedded }) {
  if (method !== 'GET' || embedded || !READ_KINDS.has(route.kind)) return false;
  if (/track-changes|respond-async/i.test(headers.prefer ?? '')) return false;
  return [...url.searchParams].every(([name, value]) => isKeptOption(name, value));
}

function keyOf({ url, origin, headers, user, caller, identity }) {
  const named = Object.entries(headers)
    .filter(([name]) => !HEADERS_WITHOUT_EFFECT.has(name) && !name.startsWith(TRACE_HEADERS))
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const { appId = null } = identity?.dataverse ?? {};
  return JSON.stringify([origin, url.href, user.systemuserid, caller.systemuserid, appId, named]);
}

// Marks a result whose written form is to be kept. The spreads between the read and the reply carry a symbol along.
const KEEP = Symbol('keep');
const nameOf = (headers, wanted) => Object.keys(headers ?? {}).find((name) => name.toLowerCase() === wanted);
/** The headers with a value in the place of the one that is there, so that they are sent in the same order. */
const withHeader = (headers, wanted, value) => ({
  ...headers,
  [nameOf(headers, wanted.toLowerCase()) ?? wanted]: value,
});

/** `answer` with its body as the text that is sent. */
function asText(answer, defaultType) {
  const type = answer.headers?.[nameOf(answer.headers, 'content-type')] ?? defaultType;
  const headers = withHeader(answer.headers, 'Content-Type', type);
  return { ...answer, headers, body: dataverseJson(answer.body, type) };
}
/**
 * A 200 answer in a form that the steps between a read and its reply leave as it is: its text, the `headers` of the read, and
 * what the metadata level and the OData version of the request made of them in `answer`.
 */
export function writtenAnswer(headers, answer, defaultType) {
  const { headers: sent, body } = typeof answer.body === 'string' ? answer : asText(answer, defaultType);
  const own = withHeader(headers, 'Content-Type', sent['Content-Type'] ?? sent[nameOf(sent, 'content-type')]);
  const version = sent['OData-Version'];
  return {
    status: 200,
    headers: version === undefined ? own : withHeader(own, 'OData-Version', version),
    body,
  };
}

/** The answer as it is sent: one that is to be kept is written here, once for this reply and the later ones. */
function written(result, defaultType) {
  const keep = result[KEEP];
  if (!keep) return result;
  const text = asText(result, defaultType);
  keep(text);
  return text;
}

/** Marks a written answer that a copy of the organization gave, with the revision of that copy. */
export const COPY_REVISION = Symbol('copy revision');

/** The kept answers of one listener: read(request, answer) gives the answer of a record read. */
export function createReadCache({
  store,
  revision,
  traces = () => null,
  elapsed = () => performance.now(),
  largest = LARGEST_CACHE,
  most = MOST_ANSWERS,
}) {
  let held = null;
  let bytes = 0;
  let clockAt = null;
  let hits = 0;
  // Least recently used first.
  const answers = new Map();
  const clear = () => {
    answers.clear();
    bytes = 0;
  };
  const drop = (key) => {
    const entry = answers.get(key);
    if (!entry) return;
    answers.delete(key);
    bytes -= entry.bytes;
  };
  /** The revision to answer for, null when no kept answer may be used: inside a transaction, or for a host without one. */
  const settle = () => {
    const offset = store.clock.now() - elapsed();
    if (clockAt === null || Math.abs(offset - clockAt) > CLOCK_SET_MS) {
      clear();
      clockAt = offset;
    }
    const current = revision();
    if (current === held) return current;
    // What an open transaction changed counts when it commits.
    if (current === null || store.transactionPending()) return null;
    clear();
    held = current;
    return current;
  };
  const put = (key, entry) => {
    entry.bytes = ENTRY_BYTES + 2 * (key.length + entry.body.length);
    if (entry.bytes > Math.min(LARGEST_ANSWER, largest)) return;
    drop(key);
    answers.set(key, entry);
    bytes += entry.bytes;
    while (bytes > largest || answers.size > most) drop(answers.keys().next().value); // NOSONAR: drop() lowers both counts
  };
  // Everything that would make the answer of a read that is running now follow more than its revision.
  const beside = () => `${store.outsideReads}|${store.transactionsStarted()}`;

  /** The kept answer again, with the spans of its read when traces are written; null when it has none for them. */
  function again(key, spans) {
    const kept = answers.get(key);
    if (!kept || (spans && kept.spans === null)) return null;
    hits++;
    answers.delete(key);
    answers.set(key, kept);
    spans?.replay(kept.spans);
    return { status: 200, headers: { ...kept.headers }, body: kept.body };
  }

  async function read(request, answer) {
    if (!mayKeep(request)) return answer();
    const at = settle();
    if (at === null) return answer();
    const key = keyOf(request);
    const log = traces();
    const spans = log?.enabled ? log : null;
    const mark = spans?.mark();
    if (mark === null) return answer();
    const kept = again(key, spans);
    if (kept) return kept;
    const pending = store.transactionPending();
    const before = beside();
    const result = await answer();
    if ((result.status ?? 200) !== 200 || !result.body || Buffer.isBuffer(result.body)) return result;
    const spansOf = () => (mark === undefined ? null : spans.recorded(mark));
    // A copy answers for one revision, whatever ran beside it here, and gives no revision when the answer followed more.
    if (Object.hasOwn(result, COPY_REVISION)) {
      const replayed = spansOf();
      if (result[COPY_REVISION] === at && settle() === at && (mark === undefined || replayed !== null))
        put(key, { body: result.body, headers: result.headers, spans: replayed });
      return result;
    }
    if (pending || typeof result.body !== 'object' || beside() !== before || settle() !== at) return result;
    const replayed = spansOf();
    if (mark !== undefined && replayed === null) return result;
    return {
      ...result,
      [KEEP]: (text) => {
        if (settle() === at) put(key, { ...writtenAnswer(result.headers, text), spans: replayed });
      },
    };
  }
  return { read, written, status: () => ({ answers: answers.size, bytes, hits }) };
}
