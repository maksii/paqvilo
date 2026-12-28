/**
 * Which inspection report X-ray holds after the panel draws. Self-contained so X-ray (lense/xray-ui.mjs) embeds it.
 *
 * `report` is the one X-ray holds; `given` is `{ report, version }` when a caller handed it through setReport
 * (panel coverageFor), with the inspection version it was read at. The panel passes `nextReport`: its own report,
 * `null` when it has none (X-ray off, so it never asked) or `undefined` to leave the choice alone.
 *
 * A given report stays while the page's inspection is still at its version and its source revision is the page's.
 * A report of the panel, a new version, an inactive inspection, an inspection error or a revision mismatch replace or
 * clear it. Returns `{ report, given }`: `report` undefined means unchanged.
 */
export function chooseXrayReport({ report, given, nextReport, inspection, inspectionError, scopeRevision }) {
  const mismatched = (candidate) =>
    candidate?.sourceRevision !== undefined && String(candidate.sourceRevision) !== scopeRevision;
  const kept =
    nextReport === null && given?.report === report && given.version === inspection?.version && !mismatched(report);
  const nextGiven = kept || nextReport === undefined ? given : null;
  if (inspectionError || inspection?.active === false || mismatched(nextReport)) return { report: null, given: null };
  return { report: kept ? report : nextReport, given: nextGiven };
}
