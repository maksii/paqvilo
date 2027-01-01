// A failed query of the fetchxml tag. The page prints the text of the portal, which names no cause, so the cause goes into a
// finding for the developer.
import path from 'node:path';
import { renderCallSite } from './render-provenance.mjs';

export const FETCH_ERROR_CODE = 'liquid-fetchxml-error';

/** Where the tag that renders now stands. The text of its source is read only when `sourcePlace` is asked for the line. */
export const renderedNode = (context) =>
  context.provenance?.source ? { source: context.provenance.source, node: context.provenance.node } : null;

/** The template, the file and the line of a rendered node; empty for a text that comes from no exported source. */
export function sourcePlace(rendered) {
  if (!rendered) return {};
  const { source } = rendered;
  const start = renderCallSite(rendered)?.start;
  const line = start === undefined ? null : source.text.slice(0, start).split(/\r\n|\r|\n/).length;
  return {
    template: source.name || source.id,
    ...(source.file && source.sourceDir ? { file: path.relative(source.sourceDir, source.file) } : {}),
    ...(line === null ? {} : { line }),
  };
}

/** The finding for a query whose results a page could not read: `variable` is the name that the tag gave it. */
export function fetchErrorFinding(error, { variable, table, rendered }) {
  const place = sourcePlace(rendered);
  const inTemplate = place.template ? ` in ${place.template}` : '';
  const atLine = place.line ? `, line ${place.line},` : '';
  const ofTable = table ? ` of ${table}` : '';
  const innerCode = error?.details?.innerCode;
  return {
    code: FETCH_ERROR_CODE,
    severity: 'error',
    table: table ?? null,
    variable,
    reason: error?.code ?? error?.name ?? null,
    ...(innerCode ? { innerCode } : {}),
    ...place,
    message: `The query ${variable}${ofTable}${inTemplate}${atLine} failed: ${error?.message ?? String(error)}`,
  };
}
