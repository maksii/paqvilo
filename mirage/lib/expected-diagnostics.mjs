// The console messages and page errors an acceptance run or a context observation expects, each with its evidence.
import { samePath, urlPath } from './acceptance-evidence.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { allowanceId, validateSourceGuard } from './source-guard.mjs';

const PAGE_ERROR_KEYS = [
  'message',
  'script',
  'sourceFile',
  'page',
  'evidence',
  'flow',
  'id',
  'sourceGuard',
  'correctedBy',
];
const CONSOLE_KEYS = ['message', 'evidence', 'id', 'sourceGuard', 'correctedBy'];

function validateCorrectedBy(label, value) {
  if (value !== undefined && (typeof value !== 'string' || !value.trim()))
    throw new Error(`${label}.correctedBy must be the id of a correction.`);
}

/**
 * The script named by an error stack's first frame with an http(s) or file: URL: `script` is a served path;
 * `scriptFile` is the file path of a script the runtime labels with its exported source file (a file: sourceURL).
 */
export function topStackScript(stack) {
  for (const line of String(stack ?? '').split('\n')) {
    const url = /\b((?:https?|file):\/\/[^\s()]+?):\d+:\d+\)?\s*$/.exec(line)?.[1];
    if (!url) continue;
    if (url.startsWith('file:')) {
      const file = urlPath(url);
      return { script: null, scriptFile: file === null ? null : decodeURIComponent(file) };
    }
    return { script: urlPath(url) };
  }
  return { script: null };
}

const pageErrorMatches = (entry, detail, text) =>
  text(entry.message) === detail.message &&
  samePath(entry.page, detail.page) &&
  (entry.script !== undefined
    ? samePath(entry.script, detail.script)
    : typeof detail.scriptFile === 'string' && detail.scriptFile.endsWith(`/${entry.sourceFile}`));

/** Throws unless an expectedPageErrors entry names the error: its message, page and one script reference. */
function validateExpectedPageErrorTarget(index, { message, page, script, sourceFile }) {
  if (typeof message !== 'string' || !message.trim())
    throw new Error(`expectedPageErrors[${index}] needs the exact error message.`);
  if (typeof page !== 'string' || !page.startsWith('/'))
    throw new Error(`expectedPageErrors[${index}] needs the page path (starting with /).`);
  if ((script === undefined) === (sourceFile === undefined))
    throw new Error(`expectedPageErrors[${index}] needs either a script path or a sourceFile, not both.`);
  if (script !== undefined && (typeof script !== 'string' || !script.startsWith('/')))
    throw new Error(`expectedPageErrors[${index}] needs the script path (starting with /).`);
  if (
    sourceFile !== undefined &&
    (typeof sourceFile !== 'string' || !sourceFile.trim() || sourceFile.startsWith('/') || sourceFile.includes('\\'))
  )
    throw new Error(`expectedPageErrors[${index}] sourceFile must be a relative path with / separators.`);
}

/** Throws unless an expectedPageErrors entry carries its evidence, a usable id and, when given, a flow name. */
function validateExpectedPageErrorRecord(index, { evidence, id, flow }) {
  if (typeof evidence !== 'string' || !evidence.trim())
    throw new Error(`expectedPageErrors[${index}] needs the evidence for the expectation.`);
  if (typeof id !== 'string' || !id.trim()) throw new Error(`expectedPageErrors[${index}] has an invalid id.`);
  if (flow !== null && (typeof flow !== 'string' || !flow.trim()))
    throw new Error(`expectedPageErrors[${index}] flow must be a flow name.`);
}

/** Validate runAcceptance expectedPageErrors entries; returns their match records. */
export function validateExpectedPageErrors(entries) {
  if (!Array.isArray(entries)) throw new Error('expectedPageErrors must be an array.');
  const byKey = new Map();
  for (const [index, entry] of entries.entries()) {
    // An ignored key, such as a misspelt flow, would make the entry excuse more than its author wrote.
    assertKnownOptions(`expectedPageErrors[${index}]`, entry ?? {}, PAGE_ERROR_KEYS);
    const {
      message,
      script,
      sourceFile,
      page,
      evidence,
      flow = null,
      id = `expected-page-error-${index + 1}`,
    } = entry ?? {};
    validateExpectedPageErrorTarget(index, { message, page, script, sourceFile });
    validateExpectedPageErrorRecord(index, { evidence, id, flow });
    if (entry.sourceGuard !== undefined)
      validateSourceGuard(`expectedPageErrors[${index}].sourceGuard`, entry.sourceGuard);
    validateCorrectedBy(`expectedPageErrors[${index}]`, entry.correctedBy);
    const key = JSON.stringify([message, script ?? null, sourceFile ?? null, page, flow]);
    if (byKey.has(key)) throw new Error(`expectedPageErrors lists the error of ${id} twice.`);
    byKey.set(key, {
      id,
      message,
      ...(script === undefined ? { sourceFile } : { script }),
      page,
      ...(flow === null ? {} : { flow }),
      evidence,
      matched: 0,
    });
  }
  return [...byKey.values()];
}

/**
 * Validate runAcceptance expectedConsole entries; returns a Map from the exact message to its match record. `text` is
 * the redaction the observer applies to console text, so an entry with the original text still finds its message.
 */
export function validateExpectedConsole(entries, { text = (message) => message } = {}) {
  if (!Array.isArray(entries)) throw new Error('expectedConsole must be an array.');
  const byMessage = new Map();
  for (const [index, entry] of entries.entries()) {
    assertKnownOptions(`expectedConsole[${index}]`, entry ?? {}, CONSOLE_KEYS);
    const { message, evidence, id = `expected-console-${index + 1}` } = entry ?? {};
    if (typeof message !== 'string' || !message.trim())
      throw new Error(`expectedConsole[${index}] needs the exact console message text.`);
    if (typeof evidence !== 'string' || !evidence.trim())
      throw new Error(`expectedConsole[${index}] needs the evidence that the reference site logs the same message.`);
    if (typeof id !== 'string' || !id.trim()) throw new Error(`expectedConsole[${index}] has an invalid id.`);
    if (entry.sourceGuard !== undefined)
      validateSourceGuard(`expectedConsole[${index}].sourceGuard`, entry.sourceGuard);
    validateCorrectedBy(`expectedConsole[${index}]`, entry.correctedBy);
    if (byMessage.has(text(message))) throw new Error(`expectedConsole lists the message of ${id} twice.`);
    byMessage.set(text(message), { id, message, evidence, matched: 0 });
  }
  return byMessage;
}

/** Whether the correction that `entry` names in `correctedBy` is one of `applied`, or a part of one. */
const isCorrected = ({ correctedBy }, applied) =>
  correctedBy !== undefined && applied.some((item) => item === correctedBy || item.startsWith(`${correctedBy}:`));

/**
 * Splits validated entries by the corrections that the runtime applies (`applied`, their ids). While the correction that
 * an entry names in `correctedBy` applies, the page does not have the defect, so its error never comes. Returns
 * `{ active, corrected }`: the lists without those entries, each entry with its id, and those as
 * `{ id, list, correctedBy }`.
 */
export function applyCorrectedBy(lists, applied = []) {
  const active = {};
  const corrected = [];
  for (const [list, entries] of Object.entries(lists)) {
    active[list] = [];
    for (const [index, entry] of entries.entries()) {
      const id = allowanceId(list, entry, index);
      if (isCorrected(entry, applied)) corrected.push({ id, list, correctedBy: entry.correctedBy });
      else active[list].push({ ...entry, id });
    }
  }
  return { active, corrected };
}

/**
 * The expectations of an acceptance run: `live` and `local` are the match records for the flows of each mode. The
 * corrections that the local runtime applies (`applied`) change nothing on the hosted site, so a live flow keeps every
 * entry. The records are shared: a match counts in whichever mode it was found. `report()` has the entries that some flow
 * could match, and in `allowancesCorrected` those that were left out of a local flow.
 */
export function flowExpectations(lists, flows, applied = []) {
  const expectedConsole = validateExpectedConsole(lists.expectedConsole);
  const expectedPageErrors = validateExpectedPageErrors(lists.expectedPageErrors);
  const rows = Object.entries({ expectedConsole: [...expectedConsole.values()], expectedPageErrors }).flatMap(
    ([list, records]) =>
      records.map((record, index) => {
        const entry = lists[list][index];
        return { list, record, correctedBy: entry.correctedBy, corrected: isCorrected(entry, applied) };
      }),
  );
  const select = (wanted) => {
    const records = new Set(rows.filter((row) => wanted(row)).map(({ record }) => record));
    return {
      expectedConsole: new Map([...expectedConsole].filter(([, record]) => records.has(record))),
      expectedPageErrors: expectedPageErrors.filter((record) => records.has(record)),
    };
  };
  const reaches = ({ record }, isLive) =>
    flows.some(({ name, mode }) => (mode === 'live') === isLive && [undefined, name].includes(record.flow));
  return {
    live: select(() => true),
    local: select(({ corrected }) => !corrected),
    report() {
      const counted = select((row) => !row.corrected || reaches(row, true));
      const leftOut = rows
        .filter((row) => row.corrected && (reaches(row, false) || !reaches(row, true)))
        .map(({ list, record, correctedBy }) => ({ id: record.id, list, correctedBy }));
      return {
        ...expectationReport(counted.expectedConsole, counted.expectedPageErrors),
        ...(leftOut.length ? { allowancesCorrected: leftOut } : {}),
      };
    },
  };
}

/** Moves the page errors an entry expects to `target.expectedPageErrors`; the others are its unexpectedPageErrors. */
export function classifyPageErrors(target, entries, { flow, text = (message) => message } = {}) {
  target.unexpectedPageErrors = [];
  for (const [index, detail] of target.pageErrorDetails.entries()) {
    const candidates = entries.filter((item) => pageErrorMatches(item, detail, text));
    const entry = candidates.find((item) => item.flow === flow) ?? candidates.find((item) => item.flow === undefined);
    if (!entry) {
      target.unexpectedPageErrors.push(target.pageErrors[index]);
      continue;
    }
    entry.matched += 1;
    target.expectedPageErrors ??= [];
    target.expectedPageErrors.push({
      message: detail.message,
      script: detail.script,
      page: detail.page,
      id: entry.id,
      evidence: entry.evidence,
    });
  }
}

/** The match counts of the expected entries, and the ids of the stale ones: an entry nothing matched fails the run. */
export function expectationReport(expectedConsole, expectedPageErrors) {
  const unmatched = (entries) => entries.filter((entry) => !entry.matched).map((entry) => entry.id);
  const report = {};
  if (expectedConsole.size) {
    report.expectedConsole = [...expectedConsole.values()];
    report.unmatchedExpectedConsole = unmatched(report.expectedConsole);
  }
  if (expectedPageErrors.length) {
    report.expectedPageErrors = expectedPageErrors;
    report.unmatchedExpectedPageErrors = unmatched(expectedPageErrors);
  }
  return report;
}
