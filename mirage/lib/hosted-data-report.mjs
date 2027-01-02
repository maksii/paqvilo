// What capture-data prints about a capture.
import { reportResult } from '../../lense/cli-contract.mjs';
import { plural } from '../../lense/findings.mjs';
import { printableText } from '../../lense/printable.mjs';

const countsOf = (columns) => {
  const counts = {};
  for (const column of columns) counts[column] = (counts[column] ?? 0) + 1;
  return counts;
};

/** One table of the report. The counts are there only when something was left out, or a declaration calls it plain text. */
const tableReport = ({ rows, withheld, plainColumns }) => ({
  rows: rows.length,
  withheld,
  ...(withheld.length ? { withheldColumns: countsOf(withheld.flatMap(({ columns }) => columns)) } : {}),
  ...(plainColumns ? { plainColumns } : {}),
});

/** What a capture holds, for a report: counts and the names of rows, never another value. */
function captureReport({ file, capture, notices }) {
  const { site, environment, capturedAt, organisation, website, identity, notReadable, tooLarge, reads } = capture;
  const datasets = Object.fromEntries(
    Object.entries(capture.datasets).map(([id, tables]) => [
      id,
      Object.fromEntries(Object.entries(tables).map(([table, captured]) => [table, tableReport(captured)])),
    ]),
  );
  return {
    file,
    site,
    environment,
    capturedAt,
    organisation,
    website,
    identity,
    datasets,
    notReadable,
    tooLarge,
    requests: reads.length,
    notices,
  };
}

const largeTables = ({ tooLarge }) => Object.values(tooLarge).flatMap((found) => Object.keys(found)).length;

const columnLines = ({ withheldColumns = {}, plainColumns = {} }) => [
  ...Object.entries(withheldColumns).map(([column, count]) => `    ${column}: ${plural(count, 'value')} not taken`),
  ...Object.entries(plainColumns).map(([column, count]) =>
    count
      ? `    ${column}: ${plural(count, 'value')} taken by plainColumns, which looked like a secret`
      : `    ${column}: plainColumns was not needed`,
  ),
];

function reportText(report) {
  const tables = Object.entries(report.datasets).flatMap(([id, found]) =>
    Object.entries(found).flatMap(([table, captured]) => [
      `  ${id}: ${table}: ${plural(captured.rows, 'row')}`,
      ...columnLines(captured),
      ...captured.withheld.map(
        (row) => `    ${row.name ?? row.id}: ${row.columns.join(', ')} not taken: looks like a secret`,
      ),
    ]),
  );
  const unread = Object.entries(report.notReadable).flatMap(([id, found]) =>
    Object.entries(found).map(
      ([table, why]) => `  ${report.tooLarge[id]?.[table] ? 'NOT CAPTURED' : 'not readable'}: ${id}: ${table}: ${why}`,
    ),
  );
  return [
    `Captured rows of ${report.site}/${report.environment} at ${report.capturedAt}`,
    `  organisation ${report.organisation}, website ${report.website.name}, read as ${report.identity ?? 'an unnamed identity'}; ${plural(report.requests, 'GET request')}`,
    ...tables,
    ...unread,
    ...report.notices.map((notice) => `Note: ${notice}`),
    `Stored in ${report.file}`,
    ...(largeTables(report)
      ? [
          `${plural(largeTables(report), 'table')} above the limit not captured. compare-data keeps the rows that the dataset has.`,
        ]
      : []),
    `Compare them: paqvilo mirage compare-data --site ${report.site} --env ${report.environment}`,
  ].join('\n');
}

/** What the command prints, and whether every table within reach was captured: `{ ok, text }`. */
export function captureOutcome(captured, { json = false } = {}) {
  const report = captureReport(captured);
  const ok = !largeTables(report);
  const text = json
    ? JSON.stringify(reportResult({ command: 'capture-data', ...report }, ok), null, 2)
    : printableText(reportText(report));
  return { ok, text };
}
