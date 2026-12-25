import { criterionRows, rowActionCriterion } from './native-form-actions.mjs';

const DEACTIVATE_LINK = 17;
// Delete and Deactivate: the row actions that were recorded with a criterion that cannot be used.
const KEPT_WITHOUT_CRITERION = new Set([4, DEACTIVATE_LINK]);

const recordKey = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();

/**
 * The ids, of `ids`, whose rows keep a row action with this criterion, or null for a criterion that cannot be used: one
 * that the portal does not ask, or whose query fails. An aggregate query is sent and turns the action off on every row.
 */
async function rowsWithAction(filter, ids, scope) {
  const { query, reason, aggregate } = rowActionCriterion(filter, scope, ids);
  const unusable = (cause) => {
    scope.report(
      `A row action's filter criteria cannot be used: ${cause}. Delete and Deactivate are on every row, any other row action on none.`,
    );
    return null;
  };
  if (reason) return unusable(reason);
  let rows;
  try {
    rows = await criterionRows(query, scope);
  } catch (error) {
    // A query that cannot run is the recorded failure. Any other error (no connection) is not the criterion's.
    if (error?.status !== 400 && error?.code !== 'UnknownEntity') throw error;
    return unusable(`its query fails (${error.message})`);
  }
  if (aggregate) return new Set();
  return new Set(rows.map((row) => recordKey(row[scope.idColumn])));
}

/**
 * The entry that a list and a subgrid add for the signed-in contact beside those of their rows, under the id of a
 * Deactivate action with a criterion (recorded 2026-12-24, one run). The dialog that associates rows is not recorded.
 */
function ownContactEntry(links, { kind, identity }) {
  const contact = identity?.contactId ?? identity?.id;
  const deactivate = links.find((link) => link.Type === DEACTIVATE_LINK);
  if (!contact || !deactivate || !['list', 'subgrid'].includes(kind)) return [];
  return [{ EntityId: contact, LinkUniqueId: deactivate.FilterCriteriaId }];
}

/**
 * `DisabledItemActionLinks` of the grid data answer: the rows of the page that lack a row action of `actions`. Each
 * criterion is asked once for the page, also when several actions share it (recorded 2026-12-24, two runs, for Delete and
 * Deactivate). A criterion that cannot be used takes neither of the two from a row (two runs); other row actions were not
 * recorded: they choose their rows the same way, and such a criterion takes them from every row.
 */
export async function disabledItemActionLinks(actions, records, scope) {
  const links = actions.filter((action) => action.position === 'item' && action.FilterCriteria);
  const ids = records.map((record) => record.Id);
  const asked = new Map();
  const disabled = [];
  for (const link of links) {
    if (!ids.length) break;
    if (!asked.has(link.FilterCriteria))
      asked.set(link.FilterCriteria, await rowsWithAction(link.FilterCriteria, ids, scope));
    const kept = asked.get(link.FilterCriteria);
    if (!kept && KEPT_WITHOUT_CRITERION.has(link.Type)) continue;
    for (const id of ids)
      if (!kept?.has(recordKey(id))) disabled.push({ EntityId: id, LinkUniqueId: link.FilterCriteriaId });
  }
  return [...disabled, ...ownContactEntry(links, scope)];
}
