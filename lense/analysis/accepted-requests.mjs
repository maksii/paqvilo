// What an accepted finding covers of PP-API-006, which has one finding for all requests of a table: only the requests that
// the entry lists. A request or a name that is added later opens the finding again.
import { isFile } from '../../mirage/lib/accepted-findings.mjs';

const RULE = 'PP-API-006';
const REQUEST_KEYS = ['file', 'methods', 'columns', 'relationships', 'reachable', 'count'];
const METHODS = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']);
// The report in JSON has all requests; a message names the first ones.
const SHOWN = 5;

const isNameList = (value) =>
  Array.isArray(value) &&
  value.every((name) => typeof name === 'string' && /^\w+$/.test(name)) &&
  new Set(value).size === value.length;

function requestProblem(request) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) return 'must be a mapping';
  const unknown = Object.keys(request).find((key) => !REQUEST_KEYS.includes(key));
  if (unknown) return `has the unknown key '${unknown}'; expected ${REQUEST_KEYS.join(', ')}`;
  const { file, methods = [], columns = [], relationships = [], reachable, count = 1 } = request;
  if (typeof file !== 'string' || !file.trim() || file.includes('*')) return 'needs the name of one file';
  if (!isNameList(columns) || !isNameList(relationships) || !(columns.length + relationships.length))
    return 'needs columns or relationships, each a list of distinct names';
  if (!isNameList(methods) || methods.some((method) => !METHODS.has(method)))
    return `needs methods as a list of distinct names out of ${[...METHODS].join(', ')}`;
  if (reachable !== undefined && reachable !== false) return 'can have only false as reachable';
  return Number.isInteger(count) && count > 0 ? null : 'needs a whole number from 1 as count';
}

const sameNames = (one = [], other = []) => one.length === other.length && one.every((name) => other.includes(name));
const sameLists = (one, other) =>
  ['methods', 'columns', 'relationships'].every((key) => sameNames(one[key], other[key]));
/** Why two listed requests could stand for the same one; null when they cannot. */
function overlap(one, other) {
  if (!sameLists(one, other) || !(isFile(one.file, other.file) || isFile(other.file, one.file))) return null;
  // The same request in code that is used and in code that nothing uses.
  if (one.file === other.file && one.reachable !== other.reachable) return null;
  return one.file === other.file ? 'is listed twice; use count' : 'can be in the same file; write longer paths';
}

/** Refuses an entry whose `requests` cannot be compared with those of a finding. */
export function checkRequests({ code, resource, requests }, refuse) {
  if (code !== RULE) refuse(`requests belongs to ${RULE} only.`);
  if (resource === undefined) refuse('requests needs resource: the site setting that the finding names.');
  if (!Array.isArray(requests) || !requests.length) refuse('requests must be a list of requests.');
  for (const [index, request] of requests.entries()) {
    const problem = requestProblem(request);
    if (problem) refuse(`request ${index + 1} ${problem}.`);
    for (const [before, other] of requests.slice(0, index).entries()) {
      const shared = overlap(other, request);
      if (shared) refuse(`request ${index + 1} names the same things as request ${before + 1} and ${shared}.`);
    }
  }
}

/** Whether a listed request is this request of a finding: the same file, methods and missing names. */
const isRequest = (listed, request) =>
  isFile(request.file, listed.file) &&
  sameLists(listed, request) &&
  (listed.reachable !== false || request.reachable === false);

const plain = (text) => (/^[\w./-]+$/.test(text) ? text : JSON.stringify(text));
/** Requests that are the same, as an entry lists them. */
function listedText([{ file, methods = [], columns = [], relationships = [], reachable }, ...others]) {
  const lists = Object.entries({ methods, columns, relationships }).filter(([, names]) => names.length);
  const parts = [`file: ${plain(file)}`, ...lists.map(([key, names]) => `${key}: [${names.join(', ')}]`)];
  if (reachable === false) parts.push('reachable: false');
  if (others.length) parts.push(`count: ${others.length + 1}`);
  return `{ ${parts.join(', ')} }`;
}
function requestsText(requests) {
  const same = ({ file, methods, columns, relationships, reachable }) =>
    JSON.stringify([file, methods, columns, relationships, reachable]);
  const groups = [...Map.groupBy(requests, same).values()];
  const more = groups.length - SHOWN;
  const shown = groups.slice(0, SHOWN).map(listedText).join(', ');
  return more > 0 ? `${shown} and ${more} more (--json lists them)` : shown;
}

/** Takes the requests of a finding out of `pool`; answers those that it does not hold, and leaves the pool as it was then. */
function take(pool, requests) {
  const taken = new Set();
  const extra = requests.filter((request) => {
    const found = pool.find((item) => !taken.has(item) && isRequest(item.listed, request));
    if (found) taken.add(found);
    return !found;
  });
  if (!extra.length) for (const item of taken) pool.splice(pool.indexOf(item), 1);
  return { extra, taken };
}

/**
 * Each request that an entry lists, as often as its count says. Those for unused code come first: they fit no other request,
 * so the order in the file changes nothing.
 */
const listedOnce = ({ requests }) =>
  requests
    .toSorted((one, other) => Number(other.reachable === false) - Number(one.reachable === false))
    .flatMap((listed) => Array.from({ length: listed.count ?? 1 }, () => ({ listed })));
const answersOf = (own, findings) => findings.map((finding) => ({ finding, ...take([...own], finding.requests) }));

/** What findings have beyond the listed requests, and what is listed that none of them has. */
function changedText(own, answers) {
  const taken = new Set(answers.flatMap((answer) => [...answer.taken]));
  const gone = new Set(own.filter((item) => !taken.has(item)).map(({ listed }) => listed));
  const other = gone.size ? `. It lists ${requestsText([...gone])}, which the finding does not have` : '';
  return requestsText(answers.flatMap(({ extra }) => extra)) + other;
}

function judgeListed(entry, findings) {
  const own = listedOnce(entry);
  const candidates = findings.filter(({ setting }) => setting === entry.resource);
  const answers = answersOf(own, candidates);
  const known = answers.filter(({ extra }) => !extra.length).map(({ finding }) => finding);
  const grown = answers.filter(({ extra, taken }) => extra.length && taken.size);
  const findingCount = known.length + grown.length;
  if (!findingCount) return { status: 'stale', findings: 0, accepted: [] };
  // The findings of one list share its requests: those in use have a finding apart from those that nothing uses.
  const pool = Array.from({ length: entry.count }, () => own.map(({ listed }) => ({ listed }))).flat();
  if (known.some(({ requests }) => take(pool, requests).extra.length))
    return { status: 'exceeded', findings: findingCount, accepted: [] };
  if (grown.length)
    return { status: 'changed', findings: findingCount, accepted: known, detail: changedText(own, answers) };
  const unused = (listed) => pool.filter((item) => item.listed === listed).length;
  const gone = entry.requests.filter((listed) => unused(listed) > (entry.count - 1) * (listed.count ?? 1));
  if (gone.length) return { status: 'repaired', findings: findingCount, accepted: known, detail: requestsText(gone) };
  return { status: 'accepted', findings: findingCount, accepted: known };
}

/** An entry without `requests` would also accept what is added later, so it accepts nothing. */
function broad(findings) {
  const [{ setting, requests }] = findings;
  const detail = `resource: ${plain(setting)}, requests: [${requestsText(requests)}]`;
  return { status: 'broad', findings: findings.length, accepted: [], detail };
}

/**
 * What an entry accepts of the findings of its rule: `{ status, findings, accepted, detail }`; null where the general
 * comparison applies, as for an entry without `requests` that matches nothing. `matching` are the findings that the other keys of the entry describe.
 */
export function judgeRequests(entry, findings, matching) {
  if (entry.code !== RULE) return null;
  if (entry.requests) {
    const own = findings.filter(
      (finding) =>
        finding.ruleId === RULE &&
        (entry.file === undefined || finding.requests.some(({ file }) => isFile(file, entry.file))) &&
        (entry.message === undefined || finding.message.includes(entry.message)),
    );
    return judgeListed(entry, own);
  }
  return matching.length ? broad(matching) : null;
}

/**
 * Why an entry that matches nothing is not stale: a finding about its setting is still among the `open` ones, with other
 * requests than it lists. Null when there is none.
 */
export function nearRequests(entry, open) {
  if (entry.code !== RULE || entry.resource === undefined) return null;
  const findings = open.filter(({ ruleId, setting }) => ruleId === RULE && setting === entry.resource);
  if (!findings.length) return null;
  if (!entry.requests) return broad(findings);
  const own = listedOnce(entry);
  const detail = changedText(own, answersOf(own, findings));
  return { status: 'changed', findings: findings.length, detail };
}
