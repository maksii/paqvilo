// A portal read whose table permissions push its query over the limit of joins and filter links: the finding for the developer
// and what each kind of read shows to the visitor.
import { reportedLinkBudget } from './fetchxml-engine.mjs';

export const PERMISSION_LIMIT_CODE = 'PERMISSION_LINK_BUDGET_EXCEEDED';
/** The text of a Liquid tag whose query failed at Dataverse (recorded 2026-12-23, two runs). */
export const INVOCATION_FAILED = 'Exception has been thrown by the target of an invocation.';

/**
 * What a visitor sees, one line for each kind of read. Liquid prints the text after "Liquid error: "; a grid answers 500
 * with it. A read with null keeps the text of the refused query: what the hosted site shows for it is not recorded.
 */
const SHOWN = Object.freeze({
  // Recorded 2026-12-23, two runs each.
  fetchxml: () => INVOCATION_FAILED,
  list: reportedLinkBudget,
  // Not recorded.
  relation: null,
  entityview: null,
  form: null,
  subgrid: null,
  associate: null,
  lookup: null,
});

/** Whether a query was refused for its number of joins and filter links. */
export const passesLinkLimit = (error) => error?.details?.innerCode === '0x8004430d';
/** Whether table permissions pushed a read over the limit. */
export const exceedsPermissionLimit = (error) => error?.details?.permissionDiagnostic?.code === PERMISSION_LIMIT_CODE;

/** The text that a kind of read shows for a query over the limit, null when the text of the error stays. */
export const limitText = (read, error) => SHOWN[read]?.(error.details) ?? null;

/** The finding that an error carries, null when the read that failed has reported it. */
export const unreportedFinding = (error) =>
  error?.details?.findingReported ? null : (error?.details?.permissionDiagnostic ?? null);

/** A list with more permission paths than this gets a finding when they could not all be counted. */
export const UNCOUNTED_LIST_PATHS = 15;
/**
 * The finding for a list whose filter links are not all known, so that it can fail on the hosted site although it works here.
 * `uncounted` names each permission with what its path has that no recording shows.
 */
export function uncountedListFinding({ table, paths, uncounted, countedLinks, limit }) {
  const reasons = [...new Set(uncounted.map((entry) => entry.reason))].join('; ');
  return {
    code: 'PERMISSION_LIST_LIMIT_UNCHECKED',
    severity: 'info',
    table,
    paths,
    countedPaths: paths - uncounted.length,
    countedLinks,
    limit,
    setting: 'FetchLinkAndFilterLimit',
    uncounted,
    message: `The limit of an OData list (${limit} joins and filter links) was not checked in full: ${uncounted.length} of the ${paths} permission paths of ${table} are not counted, because the filter that the portal sends for them is not recorded (${reasons}). On the hosted site the list can fail with 400 9004010D. Replace several permissions by one, or test the list there.`,
  };
}
