// A portal read that a limit refuses: the finding for the developer, and what each kind of read shows to the visitor when table
// permissions push its query over the limit of joins and filter links.
import { reportedLinkBudget } from './fetchxml-engine.mjs';

export const PERMISSION_LIMIT_CODE = 'PERMISSION_LINK_BUDGET_EXCEEDED';
/** The local bound on joined rows (fetchxml-engine.mjs). */
const JOIN_ROWS_CODE = 'FETCH_JOIN_LIMIT_EXCEEDED';
/** The text of Liquid for a query that failed at Dataverse (recorded 2026-12-23, two runs). */
export const INVOCATION_FAILED = 'Exception has been thrown by the target of an invocation.';

/**
 * What a visitor sees, one line for each kind of read. Liquid prints the text after "Liquid error: "; a grid answers 500
 * with it. A form has no text: it fails the whole page (failedFormPage).
 */
const SHOWN = Object.freeze({
  // Recorded 2026-12-23, two runs.
  list: reportedLinkBudget,
  // Recorded 2026-12-24, two runs each.
  relation: reportedLinkBudget,
  entityview: () => INVOCATION_FAILED,
  subgrid: reportedLinkBudget,
  lookup: reportedLinkBudget,
  // Not recorded: the dialog that associates rows is answered by the service of the subgrids.
  associate: reportedLinkBudget,
});

/** Whether a query was refused for its number of joins and filter links. */
export const passesLinkLimit = (error) => error?.details?.innerCode === '0x8004430d';
/** Whether table permissions pushed a read over the limit. */
export const exceedsPermissionLimit = (error) => error?.details?.permissionDiagnostic?.code === PERMISSION_LIMIT_CODE;

/** Whether a read failed on a permission of its table that names no relationship (unlinkedScopeError in permission-query.mjs). */
export const isUnlinkedScope = (error) => error?.code === 'ScopeRelationshipMissing';
/** The finding for a list, a subgrid or an entityview that such a permission breaks. */
export const unlinkedScopeFinding = (error, table) => ({
  code: 'PERMISSION_RELATIONSHIP_MISSING',
  severity: 'warning',
  table,
  message: `${error.reason} A list, a subgrid and an entityview of ${table} fail for this visitor.`,
});

/** The text that a kind of read shows for a query over the limit, null when the text of the error stays. */
export const limitText = (read, error) => SHOWN[read]?.(error.details) ?? null;

/**
 * The error of a form whose reads pass the limit. The portal answers 500 with its error page in place of the page, for every
 * row (recorded 2026-12-24, two runs, an Edit form with the ID in the query string). `errorPage` asks for that page.
 */
export function failedFormPage(error) {
  const { setting, limit, ordinaryLinks: countedJoins } = error.details.permissionDiagnostic;
  const failure = new Error(reportedLinkBudget({ setting, limit, countedJoins }));
  return Object.assign(failure, {
    status: 500,
    code: error.code,
    dataverse: true,
    errorPage: true,
    details: error.details,
  });
}

/** The finding that an error carries, null when the read that failed has reported it. */
export const unreportedFinding = (error) =>
  error?.details?.findingReported ? null : (error?.details?.permissionDiagnostic ?? null);

/** Whether a finding says that a limit refused a read. */
export const isReadLimit = (finding) => [PERMISSION_LIMIT_CODE, JOIN_ROWS_CODE].includes(finding?.code);
/**
 * `error` of a read, its finding reported to `diagnostic` when a limit refused the read. Without a `diagnostic`, whoever
 * answers the error reports it (unreportedFinding). An error reports once, however many callers pass it on.
 */
export function reportReadLimit(error, diagnostic) {
  const finding = unreportedFinding(error);
  if (!diagnostic || !isReadLimit(finding)) return error;
  error.details = { ...error.details, findingReported: true };
  diagnostic(finding);
  return error;
}

/**
 * A list with more permission paths than this gets a finding when they could not all be counted, and so does a list with fewer
 * whose links would pass the limit by the estimate for the others.
 */
export const UNCOUNTED_LIST_PATHS = 15;
/**
 * The finding for a list whose filter links are not all known, so that it can fail on the hosted site although it works here.
 * `uncounted` names each permission with what its path has that no recording shows; `estimatedLinks` counts its links as
 * those of a recorded path with as many steps.
 */
export function uncountedListFinding({ table, paths, uncounted, countedLinks, estimatedLinks, limit }) {
  const reasons = [...new Set(uncounted.map((entry) => entry.reason))].join('; ');
  return {
    code: 'PERMISSION_LIST_LIMIT_UNCHECKED',
    severity: 'info',
    table,
    paths,
    countedPaths: paths - uncounted.length,
    countedLinks,
    estimatedLinks,
    limit,
    setting: 'FetchLinkAndFilterLimit',
    uncounted: uncounted.map(({ permission, reason }) => ({ permission, reason })),
    message: `The limit of an OData list (${limit} joins and filter links) was not checked in full: ${uncounted.length} of the ${paths} permission paths of ${table} are not counted, because the filter that the portal sends for them is not recorded (${reasons}). If they cost as much as recorded paths of as many steps, the list has ${estimatedLinks} joins and filter links. On the hosted site the list can fail with 400 9004010D. Replace several permissions by one, or test the list there.`,
  };
}

const quotedPermissions = (paths) => paths.map(({ grant }) => `'${grant.name ?? grant.id}'`).join(', ');
const pathDetails = (paths) =>
  paths.map(({ grant, path }) => ({ permission: grant.id, lookups: path.lookups, top: path.top.scope ?? 'global' }));
/**
 * The finding for a list that Dataverse refuses, because a Parent path of the visitor has four or more lookups. With
 * `expanded` the table is one of $expand, whose path fails the whole request.
 */
export function refusedPathFinding(table, paths, { expanded = false } = {}) {
  const read = expanded ? `answer a request with $expand of ${table}` : `list ${table} over the Web API`;
  return {
    code: 'PERMISSION_LIST_PATH_TOO_LONG',
    severity: 'warning',
    table,
    paths: pathDetails(paths),
    message: `The portal cannot ${read} for this visitor: the filter that it writes for the table permission ${quotedPermissions(paths)} follows four or more lookups up to its top permission (the contact lookup of a Contact permission counts too), and Dataverse answers 501. Shorten the chain of parent permissions, give the visitor a Global Read permission on ${table}, or read the table with ?fetchXml=.`,
  };
}
/** The finding for an $expand that is empty because of such paths, and for a list (below). */
export const emptyExpandFinding = (table, paths) =>
  emptyPathOf(table, paths, true, {
    read: 'an $expand',
    answer: `so the $expand of ${table} is empty for this visitor`,
  });
/** The finding for Parent paths of three lookups to a Global permission. `alone`: the list is empty because of them. */
export function emptyPathFinding(table, paths, alone) {
  const answer = alone
    ? `so the Web API list of ${table} is empty for this visitor`
    : `but this visitor also reads ${table} through another permission, and no recording shows that list: Mirage answers every permitted row`;
  return emptyPathOf(table, paths, alone, { read: 'a Web API list', answer });
}
function emptyPathOf(table, paths, alone, { read, answer }) {
  return {
    code: 'PERMISSION_LIST_PATH_EMPTY',
    severity: 'warning',
    table,
    paths: pathDetails(paths),
    alone,
    message: `The table permission ${quotedPermissions(paths)} follows three lookups up to a Global permission. In ${read} the portal finds no row through such a path, ${answer}. Shorten the chain of parent permissions, give the visitor a Global Read permission on ${table}, or read the table with ?fetchXml=.`,
  };
}
