import { criterionRows, rowActionCriterion } from './native-form-actions.mjs';

const DEACTIVATE_LINK = 17;

const recordKey = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();

/**
 * The ids, of `ids`, whose rows keep a row action with this criterion. An aggregate query is sent and turns the action off
 * on every row (recorded 2026-12-24, one run). A criterion that the portal does not ask, or whose query fails, turns it off
 * too: the one recorded run shows the action on every row, and that is not followed until a second run agrees.
 */
async function rowsWithAction(filter, ids, scope) {
  const { query, reason, aggregate } = rowActionCriterion(filter, scope, ids);
  const none = (cause) => {
    scope.report(`A row action's filter criteria cannot be used: ${cause}. No row has the action.`);
    return new Set();
  };
  if (reason) return none(reason);
  let rows;
  try {
    rows = await criterionRows(query, scope);
  } catch (error) {
    // A query that cannot run is the recorded failure. Any other error (no connection) is not the criterion's.
    if (error?.status !== 400 && error?.code !== 'UnknownEntity') throw error;
    return none(`its query fails (${error.message})`);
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
 * criterion is asked once for the page, also when several actions share it (recorded 2026-12-24, one run, for Delete and
 * Deactivate; other row actions are taken to choose their rows the same way).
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
    for (const id of ids)
      if (!kept.has(recordKey(id))) disabled.push({ EntityId: id, LinkUniqueId: link.FilterCriteriaId });
  }
  return [...disabled, ...ownContactEntry(links, scope)];
}
