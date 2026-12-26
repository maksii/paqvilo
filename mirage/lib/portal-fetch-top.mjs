// The portal never applies `top` of FetchXML, on /_api?fetchXml=, in a Liquid fetchxml block and in the Dataverse connector
// of server logic: recorded live, a query with `top` alone returns every matching row. Dataverse itself applies it.
import fs from 'node:fs';
import path from 'node:path';
import { collectAnalysisInputs } from '../../lense/analysis/inventory.mjs';
import { fetchTopQueries } from '../../lense/analysis/content-rules.mjs';
import { ANALYSIS_LIMIT_MAXIMUMS, LIMIT_REASONS } from '../../lense/analysis/limits.mjs';

const IGNORED =
  'the portal ignores the top attribute of FetchXML and returns all matching rows. Use count, or OData $top on /_api.';
// Beside count or page the recorded query fails on /_api, so the advice is to take top out.
const PAGED =
  'the portal never applies the top attribute of FetchXML: beside count or page, Liquid ignores it and /_api?fetchXml= fails. Remove top.';

const PAGED_IN_SERVER_LOGIC =
  'the portal never applies the top attribute of FetchXML: beside count or page, the read of a server logic fails. Remove top.';

/** The line of each offset of a unit, asked in ascending order: it counts on from the one before. */
export function lineCounter() {
  let counted = {};
  return (unit, offset) => {
    if (counted.unit !== unit) counted = { unit, offset: 0, line: 1 };
    counted.line += unit.text.slice(counted.offset, offset).split('\n').length - 1;
    counted.offset = offset;
    return counted.line;
  };
}

/** A warning for each web file of text whose type the export does not name: it may be a script. */
const untyped = (sourceDir, skipped) =>
  skipped
    .filter(({ reason }) => reason === 'unknown-web-file-type')
    .map(({ file }) => ({
      code: 'PORTAL_FETCHXML_CHECK_INCOMPLETE',
      severity: 'warning',
      file: path.join(sourceDir, file),
      skipped: 1,
      message: `The check of FetchXML top did not read ${file}: neither its name nor its metadata names a type. If it is a script, give the web file a name that ends in .js.`,
    }));

/** One warning when the analysis budget left sources out: a clean report would otherwise say nothing about them. */
function unread(sourceDir, skipped) {
  const left = skipped.filter(({ reason }) => LIMIT_REASONS[reason]);
  if (!left.length) return [];
  const ceilings = [...new Set(left.map(({ reason }) => LIMIT_REASONS[reason]))];
  const settings = ceilings.map(
    (name) => `sites.<id>.analysis.limits.${name} (up to ${ANALYSIS_LIMIT_MAXIMUMS[name]})`,
  );
  return [
    {
      code: 'PORTAL_FETCHXML_CHECK_INCOMPLETE',
      severity: 'warning',
      file: sourceDir,
      // The walk stops at a count ceiling, so what lies behind it is not counted.
      skipped: left.length,
      message: `The check of FetchXML top did not read every source: at least ${left.length} left out at the ${ceilings.join(', ')} ceiling of the analysis budget. To read them all, raise ${settings.join(' and ')} in the catalogue.`,
    },
  ];
}

/** The warnings of `mirage inspect` for the Liquid sources and scripts of an imported portal, within `limits`. */
export function portalFetchTopFindings({ sourceDir, serverLogics = [] }, limits) {
  const root = fs.realpathSync.native(sourceDir);
  const serverCode = new Set(serverLogics.filter(({ file }) => file).map(({ file }) => fs.realpathSync.native(file)));
  const { units, skipped } = collectAnalysisInputs([{ path: root, id: 'source' }], limits, { platform: false });
  const lineOf = lineCounter();
  const found = [...fetchTopQueries(units)].map(({ unit, offset, paged }) => {
    // A source held in a record's YAML or XML field is reported at the line of that field.
    const line = unit.exactLocation ? lineOf(unit, offset) : unit.line;
    const pagedText = serverCode.has(path.join(root, unit.file)) ? PAGED_IN_SERVER_LOGIC : PAGED;
    return {
      code: 'PORTAL_FETCHXML_TOP_IGNORED',
      severity: 'warning',
      file: path.join(root, unit.file),
      line,
      message: `${unit.file} line ${line}: ${paged ? pagedText : IGNORED}`,
    };
  });
  return [...unread(root, skipped), ...untyped(root, skipped), ...found];
}
