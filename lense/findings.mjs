// The findings of every report: `analyze`, `lense doctor|audit|list` and `mirage bootstrap-report|preflight|
// liquid-inventory` print them in this one order and shorten them to this one summary with --summary.
import { unknownNameError } from './cli-contract.mjs';
import { printable } from './printable.mjs';

/** What a report may leave out, from most to least severe. The runtime's `info` counts as a hint. */
const SEVERITIES = ['error', 'warning', 'hint'];
/**
 * A summary stays below 50 KB however many sites and errors there are and however long their texts are. The errors are
 * those of the whole document, and SUMMARY_BYTES is what its list of sites may take.
 */
const SUMMARY_ERRORS = 25;
const SUMMARY_TEXT = 240;
const SUMMARY_CODES = 100;
const SUMMARY_BYTES = 35_000;
/** The errors a summary repeats in the `errors` list of its envelope, and per site. */
const ENVELOPE_ERRORS = 5;
/** The line length where the output is no terminal: long enough for a finding, short enough to read. */
const PIPED_COLUMNS = 200;

const severityOf = ({ severity }) => {
  if (severity === 'info') return 'hint';
  return SEVERITIES.includes(severity) ? severity : 'warning';
};
const rank = (finding) => SEVERITIES.indexOf(severityOf(finding));
const text = (value) => (typeof value === 'string' ? value : '');
const fileOf = (finding) => text(finding.file) || text(finding.source);
const codeOf = (finding) => finding.ruleId ?? finding.code ?? 'UNCODED';
const number = (value) => (Number.isFinite(value) ? value : 0);

/** The findings by severity, then file and position; findings that share all of these keep their order. */
export function sortFindings(findings) {
  return [...findings].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      fileOf(a).localeCompare(fileOf(b), 'en') ||
      number(a.line) - number(b.line) ||
      number(a.column) - number(b.column),
  );
}

/** The findings of at least `severity`; all of them without one. */
export const atLeast = (findings, severity) =>
  severity ? findings.filter((finding) => rank(finding) <= SEVERITIES.indexOf(severity)) : findings;

const clipped = (value) => (value.length > SUMMARY_TEXT ? `${value.slice(0, SUMMARY_TEXT)}...` : value);
/** The end of a path names the file. */
const clippedPath = (value) => (value.length > SUMMARY_TEXT ? `...${value.slice(-SUMMARY_TEXT)}` : value);

const summaryEntry = (finding) => ({
  code: codeOf(finding),
  ...(fileOf(finding) ? { file: clippedPath(fileOf(finding)) } : {}),
  ...(Number.isFinite(finding.line) ? { line: finding.line } : {}),
  ...(Number.isFinite(finding.column) ? { column: finding.column } : {}),
  message: clipped(text(finding.message)),
});

/** Counts by name, in the order of the names. Beyond `limit` names the rarest are counted together as `other`. */
export function countsByName(names, limit = SUMMARY_CODES) {
  const counts = new Map();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  const byCount = [...counts].sort(([a, m], [b, n]) => n - m || a.localeCompare(b, 'en'));
  const rest = byCount.slice(limit).reduce((sum, [, count]) => sum + count, 0);
  const kept = byCount.slice(0, limit).sort(([a], [b]) => a.localeCompare(b, 'en'));
  return Object.fromEntries(rest ? [...kept, ['other', rest]] : kept);
}

/** The findings that no entry of the accepted findings accepts (mirage/lib/accepted-findings.mjs). */
export const openFindings = (findings) => findings.filter((finding) => !finding.accepted);

/**
 * What --summary keeps of a report's findings: the full counts by severity and by code, and its first errors.
 * `omittedErrors` is the number of errors that are counted but not listed. Accepted findings are only counted, as `accepted`.
 */
export function findingSummary(all, limit = SUMMARY_ERRORS) {
  const findings = openFindings(all);
  const accepted = all.length - findings.length;
  const counts = Object.fromEntries(SEVERITIES.map((severity) => [severity, 0]));
  for (const finding of findings) counts[severityOf(finding)]++;
  const errors = sortFindings(findings.filter((finding) => severityOf(finding) === 'error'));
  return {
    total: findings.length,
    counts,
    codes: countsByName(findings.map(codeOf)),
    errors: errors.slice(0, limit).map(summaryEntry),
    omittedErrors: Math.max(0, errors.length - limit),
    ...(accepted ? { accepted } : {}),
  };
}

/** The errors of a summary's envelope or of one of its sites: the first ones, with their texts shortened. */
export const summarizedErrors = (errors) =>
  errors.slice(0, ENVELOPE_ERRORS).map((error) => {
    const { code, message = error?.reason ?? String(error) } = error ?? {};
    return { ...(code ? { code } : {}), message: clipped(message) };
  });

/** How many errors each site lists: one in turn, so that a site with many errors does not hide those of the others. */
function errorShares(available) {
  const shares = available.map(() => 0);
  let left = SUMMARY_ERRORS;
  for (let open = true; open && left > 0;) {
    open = false;
    for (let index = 0; index < available.length && left > 0; index++)
      if (shares[index] < available[index]) {
        shares[index]++;
        left--;
        open = true;
      }
  }
  return shares;
}

/** The entries that fit in a summary, in their order; when not all do, those that `matters` selects go first. */
export function fittingEntries(entries, matters) {
  const kept = new Set();
  let size = 0;
  for (const entry of [...entries].sort((a, b) => Number(matters(b)) - Number(matters(a)))) {
    size += Buffer.byteLength(JSON.stringify({ reports: [entry] }, null, 2));
    if (size > SUMMARY_BYTES && kept.size) break;
    kept.add(entry);
  }
  return entries.filter((entry) => kept.has(entry));
}

/**
 * The --summary of a report over several sites. `findingsOf` gives the findings of one site and `summarize` its entry,
 * from the site and its findingSummary. `totals` counts the findings and sites of the whole report, listed or not.
 */
export function summarizeSites(items, findingsOf, summarize) {
  const findings = items.map(findingsOf);
  const errorCounts = findings.map((list) => atLeast(openFindings(list), 'error').length);
  const shares = errorShares(errorCounts);
  const entries = items.map((item, index) => summarize(item, findingSummary(findings[index], shares[index])));
  const reports = fittingEntries(entries, (entry) => entry.ready === false || entry.findingSummary?.counts.error > 0);
  const { total, counts } = findingSummary(findings.flat(), 0);
  const listed = reports.reduce((sum, { findingSummary: own }) => sum + (own?.errors.length ?? 0), 0);
  return {
    reports,
    totals: {
      sites: items.length,
      omittedSites: items.length - reports.length,
      findings: total,
      counts,
      omittedFindings: total - listed,
    },
  };
}

/** The last lines of a text --summary over several sites; one site has said it all itself. */
export function totalLines({ sites, omittedSites, findings, omittedFindings, counts }) {
  if (sites < 2) return [];
  return [
    '',
    `${plural(sites, 'site')}: ${SEVERITIES.map((severity) => plural(counts[severity], severity)).join(', ')}`,
    ...(omittedFindings ? [`  ${omittedFindings} of ${plural(findings, 'finding')} counted only: use --site`] : []),
    ...(omittedSites ? [`  ${plural(omittedSites, 'site')} not listed: use --site`] : []),
  ];
}

export const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

const position = ({ file, line, column }) => {
  if (!file) return '';
  return `${[file, line, column].filter((part) => part !== undefined).join(':')}: `;
};

/** The text of a findingSummary: the counts, the listed errors and the number of findings per code. */
export function summaryLines({ counts, codes, errors, omittedErrors, accepted }) {
  const perCode = Object.entries(codes).map(([code, count]) => `${code} ${count}`);
  return [
    `Findings: ${SEVERITIES.map((severity) => plural(counts[severity], severity)).join(', ')}`,
    ...errors.map(
      (error) => `  ERROR [${error.code}] ${printable(position(error) + error.message.replaceAll(/\s+/g, ' '))}`,
    ),
    ...(omittedErrors ? [`  ${plural(omittedErrors, 'more error')}: run without --summary`] : []),
    ...(perCode.length ? [`  By code: ${perCode.join(', ')}`] : []),
    ...(accepted ? [`  Accepted: ${plural(accepted, 'finding')}`] : []),
  ];
}

const refusal = (message) => Object.assign(new Error(message), { code: 'invalid_argument' });

/** Refuses an unknown --min-severity, and one beside --summary, which lists the errors only. */
export function checkFindingOptions({ summary, 'min-severity': severity }) {
  if (severity === undefined) return;
  if (!SEVERITIES.includes(severity))
    throw unknownNameError(`--min-severity must be ${SEVERITIES.join(', ')}; got ${JSON.stringify(severity)}.`, {
      kind: 'severity',
      name: severity,
      names: SEVERITIES,
      code: 'invalid_argument',
    });
  if (summary)
    throw refusal('--summary counts every finding and lists the errors, so it cannot be combined with --min-severity.');
}

/** The number of findings --min-severity leaves out of a text report, as its last line; none when it leaves out none. */
export const hiddenLines = (findings, severity) => {
  const hidden = findings.length - atLeast(findings, severity).length;
  return hidden ? [`  ${plural(hidden, 'finding')} below ${severity} not shown (--min-severity)`] : [];
};

/**
 * One line broken at spaces to the width of the terminal, with the rest indented below it. A longer word, such as a path,
 * stays whole.
 */
export function wrapped(line, columns = process.stdout.isTTY ? process.stdout.columns : PIPED_COLUMNS) {
  if (!columns || line.length <= columns) return line;
  const text = line.trimStart();
  const lead = line.slice(0, line.length - text.length);
  const [first, ...words] = text.split(' ');
  const lines = [lead + first];
  for (const word of words) {
    const joined = `${lines.at(-1)} ${word}`;
    if (joined.length > columns) lines.push(`${lead}    ${word}`);
    else lines[lines.length - 1] = joined;
  }
  return lines.join('\n');
}
