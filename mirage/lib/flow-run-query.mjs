// What the reads of flow runs in the public API accept: simulator.flowRuns() and the testing client's flowRuns().
import { queryNames } from './admin-routes.mjs';

/** The names of the filters. */
export const FLOW_RUN_FILTERS = queryNames('/flow-runs');

const FLOW_RUN_STATUSES = Object.freeze(['Running', 'Waiting', 'Succeeded', 'Failed', 'Cancelled', 'TimedOut']);

/** The filters of `call` with checked values. A status that no run can have is refused: it would read as "there was no run". */
export function flowRunFilters(call, filters) {
  const { processId, status } = filters ?? {};
  if (processId !== undefined && (typeof processId !== 'string' || !processId.trim()))
    throw new TypeError(`${call}: processId must be the ID of a cloud flow.`);
  if (status !== undefined && !FLOW_RUN_STATUSES.includes(status))
    throw new TypeError(`${call}: status must be one of ${FLOW_RUN_STATUSES.join(', ')}.`);
  return { ...(processId === undefined ? {} : { processId }), ...(status === undefined ? {} : { status }) };
}
