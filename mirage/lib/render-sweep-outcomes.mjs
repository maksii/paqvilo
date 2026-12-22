/**
 * Declared outcomes of a render sweep: the cases it requests (`--cases`) and the baseline of known failures
 * (`--expectations`). Both files are JSON or YAML lists.
 */
import fs from 'node:fs/promises';
import YAML from 'yaml';

/** How a swept request can fail; an expectation names one or more of these. */
const SWEEP_OUTCOMES = ['liquid-error', 'server-error', 'request-failed', 'injected', 'expectation'];
const CASE_KEYS = ['route', 'query', 'role', 'expect'];
const EXPECT_KEYS = ['status', 'contains', 'notContains'];
const ENTRY_KEYS = ['route', 'query', 'persona', 'outcome', 'message', 'unsupported', 'reason'];

const object = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// eslint-disable-next-line no-control-regex -- A control byte in a request path or query is refused.
const text = (value) => typeof value === 'string' && value !== '' && !/[\x00-\x1f]/.test(value);
const texts = (value) => [value].flat();
const textList = (value) => texts(value).length > 0 && texts(value).every(text);

function fail(label, problem) {
  throw new Error(`${label} ${problem}`);
}

function knownKeys(value, allowed, label) {
  if (!object(value)) fail(label, `must be an object with ${allowed.join(', ')}.`);
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) fail(label, `has the unknown key "${unknown}"; use ${allowed.join(', ')}.`);
}

async function readList(option, file) {
  let rows;
  try {
    rows = YAML.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`--${option} ${file} is not valid JSON or YAML: ${error.message.split('\n')[0]}`, { cause: error });
  }
  if (!Array.isArray(rows) || !rows.length) fail(`--${option} ${file}`, 'must hold a non-empty list.');
  return rows;
}

/** A root-relative path, so a declared route can never address another host. */
function routeOf(value, label) {
  if (!text(value) || !value.startsWith('/') || value.startsWith('//') || /[\\?#]/.test(value))
    fail(`${label}.route`, 'must be a path starting with one "/", with the query in "query".');
  return value;
}

/** The query without its "?", from a string or a map of values. */
function queryOf(value, label) {
  if (typeof value === 'string') {
    const query = value.replace(/^\?/, '');
    if (query && (!text(query) || query.includes('#'))) fail(`${label}.query`, 'must be a query string without "#".');
    return query;
  }
  const scalar = (item) => ['string', 'number', 'boolean'].includes(typeof item);
  if (!object(value) || !Object.values(value).every((item) => texts(item).every(scalar)))
    fail(`${label}.query`, 'must be a query string or a map of parameter values.');
  const pairs = Object.entries(value).flatMap(([name, item]) => texts(item).map((entry) => [name, String(entry)]));
  return new URLSearchParams(pairs).toString();
}

function expectOf(value, label) {
  if (value === undefined) return {};
  const expect = typeof value === 'number' ? { status: value } : value;
  knownKeys(expect, EXPECT_KEYS, `${label}.expect`);
  const { status } = expect;
  if (status !== undefined && !(Number.isInteger(status) && status >= 100 && status <= 599))
    fail(`${label}.expect.status`, 'must be an HTTP status from 100 to 599.');
  for (const key of ['contains', 'notContains'])
    if (expect[key] !== undefined && !textList(expect[key])) fail(`${label}.expect.${key}`, 'must be text or a list.');
  return expect;
}

/** The validated cases of a --cases file: { route, query, roles, expect }. */
export async function loadSweepCases(file) {
  return (await readList('cases', file)).map((row, index) => {
    const label = `--cases ${file}[${index}]`;
    knownKeys(row, CASE_KEYS, label);
    const role = row.role ?? 'anonymous';
    if (!textList(role)) fail(`${label}.role`, 'must be a persona, a web role name or a list of web role names.');
    return {
      route: routeOf(row.route, label),
      query: queryOf(row.query ?? '', label),
      roles: texts(role),
      expect: expectOf(row.expect, label),
    };
  });
}

function expectationOf(row, label) {
  knownKeys(row, ENTRY_KEYS, label);
  if (row.unsupported !== undefined) {
    if (!text(row.unsupported) || ['route', 'outcome'].some((key) => row[key] !== undefined))
      fail(label, 'with "unsupported" names one Liquid construct and takes no route or outcome.');
    return { unsupported: row.unsupported, reason: row.reason ?? null };
  }
  const outcomes = row.outcome === undefined ? [] : texts(row.outcome);
  if (!outcomes.length || !outcomes.every((outcome) => SWEEP_OUTCOMES.includes(outcome)))
    fail(`${label}.outcome`, `must be one or a list of ${SWEEP_OUTCOMES.join(', ')}.`);
  for (const key of ['persona', 'message'])
    if (row[key] !== undefined && !text(row[key])) fail(`${label}.${key}`, 'must be text.');
  return {
    route: routeOf(row.route, label),
    query: row.query === undefined ? null : queryOf(row.query, label),
    persona: row.persona ?? null,
    message: row.message ?? null,
    outcomes,
    reason: row.reason ?? null,
  };
}

/** The validated entries of an --expectations file. */
export async function loadSweepExpectations(file) {
  return (await readList('expectations', file)).map((row, index) =>
    expectationOf(row, `--expectations ${file}[${index}]`),
  );
}

/** What a response does not meet of a case's `expect`, as one line each. */
export function unmetExpectations(expect, { status, body }) {
  const unmet = [];
  if (expect.status !== undefined && status !== expect.status)
    unmet.push(`status ${status}, expected ${expect.status}`);
  for (const wanted of texts(expect.contains ?? []))
    if (!body.includes(wanted)) unmet.push(`body lacks ${JSON.stringify(wanted)}`);
  for (const refused of texts(expect.notContains ?? []))
    if (body.includes(refused)) unmet.push(`body holds ${JSON.stringify(refused)}`);
  return unmet;
}

/** The failures of one result. A 5xx status that the case expects is not a server error. */
export function resultOutcomes(result) {
  const outcomes = [];
  if (result.failure) outcomes.push('request-failed');
  if (result.status >= 500 && result.status !== result.expect?.status) outcomes.push('server-error');
  if (result.liquidErrors.length || result.inlineErrors.length) outcomes.push('liquid-error');
  if (result.injected.length) outcomes.push('injected');
  if (result.expectation?.length) outcomes.push('expectation');
  return outcomes;
}

const splitUrl = (url) => {
  const parsed = new URL(url, 'http://local.invalid'); // NOSONAR: reserved placeholder host, not a real transport
  parsed.searchParams.sort();
  return { pathname: parsed.pathname.toLowerCase(), query: parsed.searchParams.toString() };
};
const same = (left, right) => left.toLowerCase() === right.toLowerCase();

/** Every swept request with the persona (or case role) it ran as and how it failed. */
function observations(runs) {
  return runs.flatMap((run) =>
    run.results.map((result) => ({
      ...splitUrl(result.url),
      url: result.url,
      persona: result.role ?? run.persona,
      outcomes: resultOutcomes(result),
      errors: [...result.liquidErrors.map((diagnostic) => diagnostic.message), ...result.inlineErrors],
    })),
  );
}

function addresses(entry, seen) {
  if (entry.persona && !same(entry.persona, seen.persona)) return false;
  const target = splitUrl(entry.query ? `${entry.route}?${entry.query}` : entry.route);
  return target.pathname === seen.pathname && (entry.query === null || target.query === seen.query);
}

function covers(entry, seen, outcome) {
  if (!entry.outcomes.includes(outcome) || !addresses(entry, seen)) return false;
  return outcome !== 'liquid-error' || !entry.message || seen.errors.every((error) => error.includes(entry.message));
}

/** Sorts each observed failure into the known (listed) and the unexpected ones; returns which entries matched. */
function sortFailures(entries, seen, result) {
  const matched = new Set();
  for (const request of seen)
    for (const outcome of request.outcomes) {
      const covering = entries.filter((entry) => !entry.unsupported && covers(entry, request, outcome));
      const row = { url: request.url, persona: request.persona, outcome };
      (covering.length ? result.known : result.unexpected).push(row);
      for (const entry of covering) matched.add(`${entries.indexOf(entry)}|${outcome}|${request.persona}`);
    }
  return matched;
}

/** An entry is stale when a persona that requested its page no longer shows the listed failure. */
function checkEntry(entry, index, { seen, matched, filtered, ran }, result) {
  const requests = seen.filter((request) => addresses(entry, request));
  if (!requests.length) {
    const excluded = (entry.persona && !ran.some((persona) => same(persona, entry.persona))) || filtered(entry);
    (excluded ? result.notChecked : result.stale).push({ ...described(entry), problem: 'not requested' });
    return;
  }
  for (const persona of new Set(requests.map((request) => request.persona)))
    for (const outcome of entry.outcomes)
      if (!matched.has(`${index}|${outcome}|${persona}`))
        result.stale.push({ ...described(entry), persona, outcome, problem: 'no longer fails this way' });
}

const described = (entry) =>
  entry.unsupported
    ? { unsupported: entry.unsupported }
    : {
        route: entry.route,
        ...(entry.query === null ? {} : { query: entry.query }),
        ...(entry.persona ? { persona: entry.persona } : {}),
        outcome: entry.outcomes.join(', '),
      };

/**
 * Compare a sweep with its baseline. `filtered(entry)` says that this sweep was narrowed so that it could not request
 * the entry's route; `ran` lists the personas and case roles it used; `unsupported` the constructs of the inventory.
 */
export function compareBaseline(entries, { runs, ran, filtered, unsupported }) {
  const result = { known: [], unexpected: [], stale: [], notChecked: [] };
  const seen = observations(runs);
  const matched = sortFailures(entries, seen, result);
  entries.forEach((entry, index) => {
    if (!entry.unsupported) return checkEntry(entry, index, { seen, matched, filtered, ran }, result);
    if (!unsupported.includes(entry.unsupported))
      result.stale.push({ ...described(entry), problem: 'no longer unsupported' });
  });
  for (const name of unsupported) {
    const listed = entries.some((entry) => entry.unsupported === name);
    (listed ? result.known : result.unexpected).push({ unsupported: name, outcome: 'unsupported' });
  }
  return result;
}

const baselineLine = (row) =>
  [
    row.unsupported ? `unsupported ${row.unsupported}` : (row.url ?? row.route),
    row.query ? `?${row.query}` : '',
    row.persona ? ` (${row.persona})` : '',
    row.outcome && !row.unsupported ? `: ${row.outcome}` : '',
    row.problem ? `, ${row.problem}` : '',
  ].join('');

/** The text report of a baseline comparison. */
export function baselineLines(baseline) {
  const section = (title, rows) => [
    `${title}: ${rows.length}`,
    ...rows.slice(0, 40).map((row) => `  ${baselineLine(row)}`),
  ];
  return [
    `-- baseline ${baseline.file}`,
    `Known failures: ${baseline.known.length}`,
    ...section('New failures', baseline.unexpected),
    ...section('Stale expectations', baseline.stale),
    ...section('Expectations not checked by this selection', baseline.notChecked),
  ];
}
