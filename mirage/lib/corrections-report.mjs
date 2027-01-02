// What the reports say about the corrections of a run: one line, a finding for each stale entry, the rows of every entry,
// the response header and the requirement rows of preflight. None of them holds a value of the portal.

import { roleRows } from './corrections-roles.mjs';
import { correctionStage } from './corrections-targets.mjs';

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const STALE = {
  'not-needed': { code: 'CORRECTION_NOT_NEEDED', hint: 'Delete the entry.' },
  'source-changed': { code: 'CORRECTION_SOURCE_CHANGED', hint: 'Check the source and update or delete the entry.' },
  'target-missing': { code: 'CORRECTION_TARGET_MISSING', hint: 'Check the target and update or delete the entry.' },
};
// The entry is not stale: its own optional file is not on this computer.
const FILE_MISSING = {
  code: 'CORRECTION_FILE_MISSING',
  hint: 'Add the file, or delete the entry when nobody needs it.',
};
const noticeOf = (status) => (status === 'file-missing' ? FILE_MISSING : STALE[status]);
export const isStaleStatus = (status) => Object.hasOwn(STALE, status);

const NOT_LOADED = {
  portal: 'This run loads no portal records.',
  solution: 'This run loads no Solution, or the first portal of its organization does not have the entry.',
  variables: 'This run loads no values of a deployment profile.',
  roles: 'This run has no data.',
};

const publicRow = ({ detail: _detail, ...row }) => row;

/** The rows of every entry in file order, with what they found and wanted (`detail`), which no other report shows. */
export function correctionRows(plan, { portal, variables = [] }) {
  if (!plan) return [];
  const loaded = [portal?.corrections?.rows, variables, plan.solution?.rows, roleRows(plan)];
  const rows = new Map(loaded.flatMap((list) => list ?? []).map((row) => [row.id, row]));
  return plan.entries.map(
    (entry) =>
      rows.get(entry.id) ?? {
        id: entry.id,
        ...(entry.group === undefined ? {} : { group: entry.group }),
        status: 'not-selected',
        message: NOT_LOADED[correctionStage(entry)],
        purpose: entry.purpose,
        reason: entry.reason,
        changesAccess: entry.changesAccess,
        change: entry.change,
        target: entry.target,
        record: null,
        file: entry.file,
        sourceFile: null,
        detail: null,
      },
  );
}

/**
 * The report of a run: `line` (correctionsLine), `apply` (the switch), `profile`, `configured` (how many entries the site has), `applied` (their
 * ids), `counts` by status and `entries`. `active` is the loaded deployment profile, `portal` the imported one.
 */
export function correctionsReport(active, portal = null) {
  const plan = active?.corrections;
  const entries = correctionRows(plan, { portal, variables: active?.variableCorrections }).map(publicRow);
  const counts = {};
  for (const { status } of entries) counts[status] = (counts[status] ?? 0) + 1;
  const report = {
    apply: plan?.apply ?? 'all',
    profile: plan?.profile ?? null,
    configured: entries.length,
    applied: entries.filter((entry) => entry.status === 'applied').map((entry) => entry.id),
    counts,
    entries,
  };
  return { line: correctionsLine(report), ...report };
}

/** Its switch value and applied ids alone, for the reports of test runs. */
export const correctionsStamp = ({ apply, configured, applied }) => ({ apply, configured, applied });

function appliedPart(entries) {
  const applied = entries.filter((entry) => entry.status === 'applied');
  const defects = applied.filter((entry) => entry.purpose === 'fixes-defect').length;
  const access = applied.filter((entry) => entry.changesAccess).length;
  const notes = [
    ...(defects ? [plural(defects, 'fixes a defect', 'fix defects')] : []),
    ...(access ? [plural(access, 'changes access', 'change access')] : []),
  ];
  const count = `${applied.length} applied`;
  return notes.length ? `${count} (${notes.join(', ')})` : count;
}

/** One line such as `Corrections: 5 applied (2 fix defects, 1 changes access), 1 no longer needed`; null without any. */
function correctionsLine(report) {
  if (!report.configured) return null;
  const { counts, entries, apply } = report;
  const parts = [
    ...(counts['not-needed'] ? [`${counts['not-needed']} no longer needed`] : []),
    ...(counts['source-changed'] ? [`${counts['source-changed']} not matching the source`] : []),
    ...(counts['target-missing'] ? [`${counts['target-missing']} without a record`] : []),
    ...(counts['file-missing'] ? [`${counts['file-missing']} without the file it names`] : []),
    ...(counts.pending ? [`${counts.pending} checked at the start`] : []),
    ...(counts['not-selected'] ? [`${counts['not-selected']} not selected`] : []),
  ];
  const title = apply === 'all' ? 'Corrections' : `Corrections (${apply})`;
  return `${title}: ${[appliedPart(entries), ...parts].join(', ')}`;
}

export const targetText = ({ table, record, language }, field) => {
  const name = language ? `${table} ${record} (${language})` : `${table} ${record}`;
  return field && field !== 'statecode' ? `${name}, ${field}` : name;
};

/** A warning for each entry of the run that did not apply because of what the source holds, or without its file. */
export const correctionFindings = (report) =>
  (report?.entries ?? [])
    .filter((entry) => noticeOf(entry.status))
    .map((entry) => ({
      code: noticeOf(entry.status).code,
      severity: 'warning',
      correction: entry.id,
      file: entry.file,
      message: `Correction ${entry.id} (${targetText(entry.target, entry.field)}) is not applied: ${entry.message} ${noticeOf(entry.status).hint}`,
    }));

/** The `correction` requirement of preflight for each entry that the run selects and that is known before the start. */
export const correctionRequirements = (report) =>
  (report?.entries ?? [])
    .filter((entry) => !['not-selected', 'pending', 'file-missing'].includes(entry.status))
    .map((entry) => ({
      id: `correction:${entry.id}`,
      kind: 'correction',
      source: { file: entry.file },
      status: entry.status === 'applied' ? 'satisfied' : 'missing',
      reason: isStaleStatus(entry.status) ? STALE[entry.status].code : null,
      resolution: entry.status === 'applied' ? { by: 'correction' } : null,
      message: isStaleStatus(entry.status) ? `${entry.message} ${STALE[entry.status].hint}` : null,
    }));

export const CORRECTIONS_HEADER = 'x-sim-corrections';
const HEADER_LENGTH = 2000;

/**
 * The header value: the applied ids in file order. Where a client could refuse a longer one it ends with `+N more`, the
 * number of ids that are left out, and has `HEADER_LENGTH` characters at most with that mark. The status of the runtime
 * has all of them (`corrections.applied`).
 */
export function correctionsHeader(applied) {
  const whole = applied.join(', ');
  if (whole.length <= HEADER_LENGTH) return whole;
  let shown = applied.length;
  let value;
  do {
    shown--;
    value = [...applied.slice(0, shown), `+${applied.length - shown} more`].join(', ');
  } while (value.length > HEADER_LENGTH);
  return value;
}
