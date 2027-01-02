// The accepted findings (mirage/lib/accepted-findings.mjs) in the reports of preflight and inspect.
import { acceptedFindingsOf, configuredAcceptedFindings, readAcceptedFindings } from './accepted-findings.mjs';

/** A status that one portal gives an entry stands before those that follow; an entry is stale when no portal needs it. */
const STATUS_ORDER = ['exceeded', 'refused', 'expired', 'accepted', 'stale', 'not-checked'];

/**
 * The accepted findings for the `scopes` of one run, one for each reported portal or runtime: `{ catalogue, portal, project,
 * site, environment, profile, profileConfig }`. Null when none configures any. An entry expires by the calendar of the
 * people who wrote it (`today`), never by the time a runtime simulates.
 */
export async function reportAcceptance(command, scopes, { today = new Date().toISOString().slice(0, 10) } = {}) {
  const read = new Map();
  const members = [];
  for (const { catalogue, portal, project, ...scope } of scopes) {
    const configured = configuredAcceptedFindings({ catalogue, portal, project });
    if (!configured) {
      members.push(null);
      continue;
    }
    const key = JSON.stringify(configured);
    if (!read.has(key)) read.set(key, await readAcceptedFindings(configured));
    members.push(acceptedFindingsOf(read.get(key), { command, today, ...scope }));
  }
  if (!read.size) return null;
  return {
    /** The findings of scope `index` with `accepted` on those that an entry accepts; `shared` are about every scope. */
    accept(index, findings, shared = []) {
      const entries = members[index]?.accept([...findings, ...shared]) ?? new Map();
      return (finding) => (entries.has(finding) ? { ...finding, accepted: entries.get(finding) } : finding);
    },
    result() {
      const results = members.filter(Boolean).map((member) => member.result());
      const rank = ({ status }) => STATUS_ORDER.indexOf(status);
      const best = new Map();
      for (const entry of results.flatMap(({ entries }) => entries)) {
        const key = `${entry.file}\0${entry.id}`;
        if (!best.has(key) || rank(entry) < rank(best.get(key))) best.set(key, entry);
      }
      const problems = new Map();
      for (const problem of results.flatMap((result) => result.problems)) {
        const { status } = best.get(`${problem.file}\0${problem.resource}`);
        if (problem.code === `ACCEPTED_FINDING_${status.toUpperCase()}`) problems.set(problem.message, problem);
      }
      return { entries: [...best.values()], problems: [...problems.values()] };
    },
  };
}

/** What makes a report impossible rather than imperfect: a source that cannot be read, or a state that cannot be used. */
const isFailedRun = ({ kind, code, root }) =>
  kind === 'state' || Boolean(kind && root) || String(code ?? '').startsWith('invalid');
const refusable = (finding) => (isFailedRun(finding) ? { ...finding, cannotAccept: true } : finding);

/**
 * Applies `acceptance` to an inspect report: its findings with their entry, `acceptedFindings`, and the `problems` of the
 * entries, which are `errors` of a `gated` run and diagnostics otherwise.
 */
export function acceptInspection(report, acceptance, { gated }) {
  if (!acceptance) return { report, problems: [] };
  const originals = new Map();
  const listed = (findings = []) =>
    findings.map((finding) => {
      const checked = refusable(finding);
      originals.set(checked, finding);
      return checked;
    });
  const top = listed(report.diagnostics);
  const solutions = listed(report.solutionDiagnostics);
  // A standalone runtime reports an empty list of portals and is one scope itself.
  const scopes = report.portals?.length ? report.portals : [null];
  const portals = scopes.map((portal) => listed(portal?.diagnostics));
  const marks = portals.map((findings, index) => acceptance.accept(index, findings, [...top, ...solutions]));
  const shown = (finding, mark) => {
    const marked = mark(finding);
    return marked.accepted ? { ...originals.get(finding), accepted: marked.accepted } : originals.get(finding);
  };
  const sharedMark = (finding) => marks.map((mark) => mark(finding)).find((item) => item.accepted) ?? finding;
  const { entries, problems } = acceptance.result();
  return {
    report: {
      ...report,
      ...(report.portals
        ? {
            portals: report.portals.map((portal, index) => ({
              ...portal,
              diagnostics: portals[index].map((finding) => shown(finding, marks[index])),
            })),
          }
        : {}),
      ...(report.solutionDiagnostics
        ? { solutionDiagnostics: solutions.map((finding) => shown(finding, sharedMark)) }
        : {}),
      diagnostics: [...top.map((finding) => shown(finding, sharedMark)), ...(gated ? [] : problems)],
      acceptedFindings: entries,
    },
    problems,
  };
}

/**
 * Applies `acceptance` to a preflight report in place. An accepted requirement does not block. Answers whether the entries
 * themselves fail a `gated` run.
 */
export function acceptPreflight(report, acceptance, { gated }) {
  if (!acceptance) return false;
  const requirements = report.requirements.map((row) => {
    if (row.status === 'satisfied') return { row };
    const code = `${row.kind}-${row.status}`;
    return { row, finding: refusable({ ...row, code }) };
  });
  const diagnostics = report.diagnostics.map(refusable);
  const mark = acceptance.accept(0, [...requirements.flatMap(({ finding }) => finding ?? []), ...diagnostics]);
  report.requirements = requirements.map(({ row, finding }) => {
    const accepted = finding && mark(finding).accepted;
    return accepted ? { ...row, blocking: false, accepted } : row;
  });
  const accepted = report.requirements.filter((row) => row.accepted).length;
  report.summary = {
    ...report.summary,
    blocking: report.requirements.filter((row) => row.blocking).length,
    ...(accepted ? { accepted } : {}),
  };
  const { entries, problems } = acceptance.result();
  report.diagnostics = [
    ...diagnostics.map((finding, index) => {
      const { accepted: entry } = mark(finding);
      return entry ? { ...report.diagnostics[index], accepted: entry } : report.diagnostics[index];
    }),
    ...problems.map((problem) => (gated ? { ...problem, severity: 'error' } : problem)),
  ];
  report.acceptedFindings = entries;
  return gated && problems.length > 0;
}
